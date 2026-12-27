'use strict';

// A stand-in for the air fryer: speaks the same UDP miIO protocol and answers
// get_properties / set_properties with a state we can inspect and change.

const crypto = require('crypto');
const dgram = require('dgram');

class MockFryer {
  constructor({ token, port = 54322, state = {} } = {}) {
    this.token = Buffer.from(token, 'hex');
    this.key = crypto.createHash('md5').update(this.token).digest();
    this.iv = crypto.createHash('md5').update(this.key).update(this.token).digest();
    this.did = 753537895;
    this.port = port;
    this.state = {
      top: 180,
      bottom: 200,
      topTime: 15,
      bottomTime: 25,
      topLeft: 0,
      bottomLeft: 0,
      main: 1,
      topStatus: 1,
      bottomStatus: 1,
      ...state,
    };
    this.requests = [];
    this.actions = [];
    this.failWrites = null;
    this.silent = false;
    this.silentAfterHandshake = false;
    this.socket = null;
  }

  async start() {
    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (msg, rinfo) => this._onMessage(msg, rinfo));
    await new Promise((resolve) => this.socket.bind(this.port, '127.0.0.1', resolve));
    return this;
  }

  async stop() {
    if (!this.socket) {
      return;
    }
    const socket = this.socket;
    this.socket = null;
    await new Promise((resolve) => socket.close(resolve));
  }

  _reply(rinfo, buffer) {
    this.socket.send(buffer, 0, buffer.length, rinfo.port, rinfo.address);
  }

  _onMessage(msg, rinfo) {
    if (msg.length === 32 && msg.readUInt16BE(0) === 0x2131) {
      if (this.silent) {
        return;
      }
      const reply = Buffer.alloc(32);
      reply.writeUInt16BE(0x2131, 0);
      reply.writeUInt16BE(0x20, 2);
      reply.writeUInt32BE(this.did, 8);
      reply.writeUInt32BE(Math.floor(Date.now() / 1000) >>> 0, 12);
      this.token.copy(reply, 16);
      this._reply(rinfo, reply);
      return;
    }
    if (this.silent || this.silentAfterHandshake) {
      return;
    }

    let request;
    try {
      request = this._decrypt(msg);
    } catch (err) {
      return;
    }
    this.requests.push(request);

    const reply = { id: request.id, ...this._handle(request) };
    this._reply(rinfo, this._encrypt(Buffer.from(JSON.stringify(reply), 'utf8')));
  }

  _value(siid, piid) {
    if (siid === 6 && piid === 6) {
      return this.state.top;
    }
    if (siid === 7 && piid === 6) {
      return this.state.bottom;
    }
    if (siid === 6 && piid === 4) {
      return this.state.topTime;
    }
    if (siid === 7 && piid === 4) {
      return this.state.bottomTime;
    }
    if (siid === 6 && piid === 5) {
      return this.state.topLeft;
    }
    if (siid === 7 && piid === 5) {
      return this.state.bottomLeft;
    }
    if (siid === 2 && piid === 26) {
      return this.state.main;
    }
    if (siid === 6 && piid === 2) {
      return this.state.topStatus;
    }
    if (siid === 7 && piid === 2) {
      return this.state.bottomStatus;
    }
    return 0;
  }

  _handle(request) {
    if (request.method === 'get_properties') {
      return {
        result: request.params.map((param) => ({
          did: String(this.did),
          siid: param.siid,
          piid: param.piid,
          code: 0,
          value: this._value(param.siid, param.piid),
        })),
      };
    }

    if (request.method === 'action') {
      // The device rejects an array here with -32602, exactly like the real one.
      if (Array.isArray(request.params) || !request.params || typeof request.params !== 'object') {
        return { error: { code: -32602, message: 'Invalid param.' } };
      }
      const param = request.params;
      this.actions.push(param);
      if (param.siid === 6 || param.siid === 7) {
        const top = param.siid === 6;
        const key = top ? 'topStatus' : 'bottomStatus';
        const timeKey = top ? 'topTime' : 'bottomTime';
        const leftKey = top ? 'topLeft' : 'bottomLeft';
        if (param.aiid === 1) {
          this.state[key] = 3;
          this.state[leftKey] = this.state[timeKey];
        } else if (param.aiid === 2) {
          this.state[key] = 1;
          this.state[leftKey] = 0;
        }
        return { result: [{ did: String(this.did), siid: param.siid, aiid: param.aiid, code: 0 }] };
      }
      return { error: { code: -1, message: 'invalid action' } };
    }

    if (request.method === 'set_properties') {
      if (this.failWrites) {
        return { error: this.failWrites };
      }
      const param = request.params[0] || {};
      if (param.siid === 6 && param.piid === 6) {
        this.state.top = param.value;
      } else if (param.siid === 7 && param.piid === 6) {
        this.state.bottom = param.value;
      } else if (param.siid === 6 && param.piid === 4) {
        this.state.topTime = param.value;
      } else if (param.siid === 7 && param.piid === 4) {
        this.state.bottomTime = param.value;
      } else {
        return { error: { code: -704010000, message: 'property is not writable' } };
      }
      return {
        result: [{ did: String(this.did), siid: param.siid, piid: param.piid, code: 0 }],
      };
    }

    return { error: { code: -1, message: `invalid method ${request.method}` } };
  }

  _encrypt(data) {
    const cipher = crypto.createCipheriv('aes-128-cbc', this.key, this.iv);
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    const header = Buffer.alloc(32);
    header.writeUInt16BE(0x2131, 0);
    header.writeUInt16BE(32 + encrypted.length, 2);
    header.writeUInt32BE(0, 4);
    header.writeUInt32BE(this.did, 8);
    header.writeUInt32BE(Math.floor(Date.now() / 1000) >>> 0, 12);
    const digest = crypto.createHash('md5')
      .update(header.subarray(0, 16))
      .update(this.token)
      .update(encrypted)
      .digest();
    digest.copy(header, 16);
    return Buffer.concat([header, encrypted]);
  }

  _decrypt(msg) {
    const checksum = msg.subarray(16, 32);
    const encrypted = msg.subarray(32);
    const digest = crypto.createHash('md5')
      .update(msg.subarray(0, 16))
      .update(this.token)
      .update(encrypted)
      .digest();
    if (!checksum.equals(digest)) {
      throw new Error('checksum mismatch');
    }
    const decipher = crypto.createDecipheriv('aes-128-cbc', this.key, this.iv);
    const data = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    let end = data.length;
    while (end > 0 && data[end - 1] === 0) {
      end--;
    }
    return JSON.parse(data.subarray(0, end).toString('utf8'));
  }
}

module.exports = { MockFryer };
