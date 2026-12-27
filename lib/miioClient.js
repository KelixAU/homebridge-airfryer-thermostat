'use strict';

// Minimal miIO transport for miot-spec devices: UDP handshake, AES-128-CBC
// payloads and the get_properties / set_properties calls. No cloud, no
// dependencies beyond node itself.

const crypto = require('crypto');
const dgram = require('dgram');

const DEVICE_PORT = 54321;
const HANDSHAKE_PACKET = Buffer.from(
  '21310020ffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex');
const HANDSHAKE_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 4000;
const STAMP_MAX_AGE_MS = 120000;

const RECOVERABLE_CODES = [-30001, -9999, -30012];

class MiioError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'MiioError';
    this.code = code;
  }
}

class MiioClient {
  constructor({ address, token, log, port = DEVICE_PORT, maxProperties = 4 }) {
    this.address = address;
    this.port = port;
    this.log = log && typeof log.debug === 'function' ? log : { debug: () => {} };
    this.maxProperties = maxProperties;

    this.token = null;
    this.key = null;
    this.iv = null;

    this.did = null;
    this.stamp = 0;
    this.stampAt = 0;

    this.lastId = 0;
    this.pending = new Map();
    this.handshakePromise = null;
    this.handshakeWaiter = null;
    this.socket = null;
    this.socketReady = null;
    this.closed = false;

    this.setToken(token);
  }

  setToken(token) {
    if (typeof token !== 'string' || !/^[0-9a-fA-F]{32}$/.test(token)) {
      throw new MiioError('The device token must be 32 hex characters', 'invalid-token');
    }
    this.token = Buffer.from(token, 'hex');
    this.key = crypto.createHash('md5').update(this.token).digest();
    this.iv = crypto.createHash('md5').update(this.key).update(this.token).digest();
  }

  /*----------========== SOCKET ==========----------*/

  _ensureSocket() {
    if (this.socketReady) {
      return this.socketReady;
    }
    this.socketReady = new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      socket.on('message', (msg, rinfo) => this._onMessage(msg, rinfo));
      socket.on('error', (err) => {
        this.log.debug(`UDP socket error for ${this.address}: ${err.message}`);
      });
      socket.once('listening', () => resolve(socket));
      this.socket = socket;
      try {
        // Bind explicitly so the socket is receiving before the first send, and
        // so every request comes from one stable local port.
        socket.bind(0, '0.0.0.0');
      } catch (err) {
        reject(err);
      }
    });
    return this.socketReady;
  }

  async _send(buffer) {
    const socket = await this._ensureSocket();
    await new Promise((resolve, reject) => {
      // The short form: (message, port, address, callback).
      socket.send(buffer, this.port, this.address, (err) => {
        if (err) {
          this.log.debug(`Send to ${this.address}:${this.port} failed: ${err.message}`);
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  close() {
    this.closed = true;
    for (const [, pending] of this.pending) {
      pending.reject(new MiioError('Client closed', 'closed'));
    }
    this.pending.clear();
    if (this.socket) {
      try {
        this.socket.close();
      } catch (err) {
        this.log.debug(`Could not close the socket: ${err.message}`);
      }
      this.socket = null;
    }
    this.socketReady = null;
  }

  /*----------========== HANDSHAKE ==========----------*/

  async handshake({ force = false } = {}) {
    if (this.closed) {
      throw new MiioError('Client closed', 'closed');
    }
    const fresh = this.did && this.stampAt && (Date.now() - this.stampAt) < STAMP_MAX_AGE_MS;
    if (fresh && !force) {
      return;
    }
    if (this.handshakePromise) {
      return this.handshakePromise;
    }

    this.handshakePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handshakeWaiter = null;
        this.handshakePromise = null;
        reject(new MiioError(
          `No answer from ${this.address}:${this.port} (handshake timed out)`, 'timeout'));
      }, HANDSHAKE_TIMEOUT_MS);

      this.handshakeWaiter = () => {
        clearTimeout(timer);
        this.handshakeWaiter = null;
        this.handshakePromise = null;
        resolve();
      };

      this._send(HANDSHAKE_PACKET).catch((err) => {
        clearTimeout(timer);
        this.handshakeWaiter = null;
        this.handshakePromise = null;
        reject(err);
      });
    });

    return this.handshakePromise;
  }

  /*----------========== PACKETS ==========----------*/

  _onMessage(msg, rinfo) {
    if (rinfo.address !== this.address) {
      this.log.debug(`Ignored a ${msg.length}-byte packet from ${rinfo.address}:${rinfo.port} (expected ${this.address}).`);
      return;
    }
    this.log.debug(`Received a ${msg.length}-byte packet from ${rinfo.address}:${rinfo.port}.`);
    if (msg.length === 32) {
      // Handshake reply: device id, stamp, and (on older firmware) the token.
      this.did = msg.readUInt32BE(8);
      const stamp = msg.readUInt32BE(12);
      if (stamp > 0) {
        this.stamp = stamp;
        this.stampAt = Date.now();
      }
      const waiter = this.handshakeWaiter;
      if (waiter) {
        waiter();
      }
      return;
    }
    if (msg.length < 32) {
      return;
    }

    const stamp = msg.readUInt32BE(12);
    if (stamp > 0) {
      this.stamp = stamp;
      this.stampAt = Date.now();
    }

    let payload;
    try {
      payload = this._decrypt(msg);
    } catch (err) {
      this.log.debug(`Dropped a packet from ${this.address}: ${err.message}`);
      return;
    }
    if (!payload || typeof payload.id === 'undefined') {
      return;
    }

    const pending = this.pending.get(payload.id);
    if (!pending) {
      return;
    }
    this.pending.delete(payload.id);

    if (payload.error) {
      pending.reject(new MiioError(
        payload.error.message || 'The device returned an error', payload.error.code));
    } else {
      pending.resolve(payload.result);
    }
  }

  _encrypt(data) {
    if (!this.did) {
      throw new MiioError('Handshake needed before sending', 'no-handshake');
    }
    const cipher = crypto.createCipheriv('aes-128-cbc', this.key, this.iv);
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);

    const header = Buffer.alloc(32);
    header.writeUInt16BE(0x2131, 0);
    header.writeUInt16BE(32 + encrypted.length, 2);
    header.writeUInt32BE(0, 4);
    header.writeUInt32BE(this.did, 8);
    const stamp = this.stampAt
      ? (this.stamp + Math.floor((Date.now() - this.stampAt) / 1000)) >>> 0
      : 0xffffffff;
    header.writeUInt32BE(stamp, 12);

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
    if (encrypted.length === 0) {
      return null;
    }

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
    const text = data.subarray(0, end).toString('utf8')
      .replace(/[\x00-\x09\x0B-\x0C\x0E-\x1F\x7F-\x9F]/g, ''); // eslint-disable-line no-control-regex
    if (!text) {
      return null;
    }
    return JSON.parse(text);
  }

  /*----------========== REQUESTS ==========----------*/

  async _request(method, params, timeoutMs) {
    await this.handshake();

    const id = this.lastId >= 9999 ? 1 : this.lastId + 1;
    this.lastId = id;
    const body = JSON.stringify({ id, method, params });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new MiioError(
          `No answer from ${this.address} for ${method}`, 'timeout'));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this._send(this._encrypt(Buffer.from(body, 'utf8'))).catch((err) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  async call(method, params, { timeoutMs = REQUEST_TIMEOUT_MS, retries = 1 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await this._request(method, params, timeoutMs);
      } catch (err) {
        lastError = err;
        const recoverable = err.code === 'timeout' || RECOVERABLE_CODES.includes(err.code);
        if (!recoverable) {
          throw err;
        }
        this.stampAt = 0;
      }
    }
    throw lastError;
  }

  async _callMiot(method, fallbackMethod, params, options) {
    try {
      return await this.call(method, params, options);
    } catch (err) {
      if (fallbackMethod && (err.code === -1 || /method/i.test(err.message || ''))) {
        return this.call(fallbackMethod, params, options);
      }
      throw err;
    }
  }

  _propertyParams(properties) {
    return properties.map((property) => {
      const param = { siid: property.siid, piid: property.piid };
      if (this.did) {
        param.did = String(this.did);
      }
      return param;
    });
  }

  async readProperties(properties) {
    const result = await this._callMiot(
      'get_properties', 'miotspec_prop_get', this._propertyParams(properties));
    if (!Array.isArray(result)) {
      throw new MiioError('The device sent an unexpected reply', 'bad-reply');
    }
    const values = new Map();
    for (const item of result) {
      if (!item || typeof item.siid === 'undefined') {
        continue;
      }
      values.set(`${item.siid}:${item.piid}`, { code: item.code, value: item.value });
    }
    return values;
  }

  // miIO's action method takes ONE params object, unlike get/set_properties,
  // which take an array. Sending an array gets -32602 "Invalid param".
  async action({ siid, aiid, params = [] }) {
    const body = { siid, aiid, in: params };
    if (this.did) {
      body.did = String(this.did);
    }
    const result = await this._callMiot('action', 'miotspec_action', body);
    const item = Array.isArray(result) ? result[0] : result;
    if (item && typeof item.code === 'number' && item.code !== 0) {
      throw new MiioError(`The device refused the action (siid ${siid}, aiid ${aiid})`, item.code);
    }
    return item;
  }

  async writeProperty({ siid, piid, value }) {
    const params = this._propertyParams([{ siid, piid }]);
    params[0].value = value;
    const result = await this._callMiot(
      'set_properties', 'miotspec_prop_set', params);
    const item = Array.isArray(result) ? result[0] : null;
    if (item && typeof item.code === 'number' && item.code !== 0) {
      throw new MiioError(
        `The device refused the write (siid ${siid}, piid ${piid})`, item.code);
    }
    return item;
  }
}

module.exports = { MiioClient, MiioError, DEVICE_PORT };
