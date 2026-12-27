'use strict';

// Finds miIO devices on the local network by broadcasting the hello packet and
// reading the 32-byte replies. Used when the configured IP stops answering,
// which happens when the fryer takes a different address from the router.

const dgram = require('dgram');
const net = require('net');
const os = require('os');

const PORT = 54321;
const HELLO = Buffer.from('21310020' + 'ff'.repeat(28), 'hex');

function broadcastAddresses(interfaces = os.networkInterfaces()) {
  const addresses = new Set(['255.255.255.255']);
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.internal || !net.isIPv4(entry.address) || !net.isIPv4(entry.netmask)) {
        continue;
      }
      const ip = entry.address.split('.').map(Number);
      const mask = entry.netmask.split('.').map(Number);
      if (mask.join('.') === '255.255.255.255' || mask.join('.') === '255.255.255.254') {
        continue;
      }
      addresses.add(ip.map((octet, index) => (octet | (255 ^ mask[index]))).join('.'));
    }
  }
  return [...addresses];
}

function parseHello(message, remote) {
  if (message.length !== 32 || message.readUInt16BE(0) !== 0x2131) {
    return null;
  }
  const deviceId = message.readUInt32BE(8);
  if (!deviceId || deviceId === 0xffffffff) {
    return null;
  }
  return { deviceId: String(deviceId), address: remote.address };
}

function discover({ timeoutMs = 2500, retryMs = 700 } = {}) {
  const targets = broadcastAddresses();
  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket('udp4');
    let retryTimer = null;
    let done = false;

    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      clearInterval(retryTimer);
      try {
        socket.close();
      } catch (err) {
        // already closed
      }
      resolve([...found.values()]);
    };

    const timer = setTimeout(finish, timeoutMs);

    socket.on('error', finish);
    socket.on('message', (message, remote) => {
      const parsed = parseHello(message, remote);
      if (parsed) {
        found.set(parsed.deviceId, parsed);
      }
    });
    socket.on('listening', () => {
      try {
        socket.setBroadcast(true);
      } catch (err) {
        // some interfaces refuse; the sends below still go out
      }
      const probe = () => {
        for (const address of targets) {
          socket.send(HELLO, PORT, address, () => {});
        }
      };
      retryTimer = setInterval(probe, retryMs);
      probe();
    });

    try {
      socket.bind(0, '0.0.0.0');
    } catch (err) {
      finish();
    }
  });
}

module.exports = { discover, broadcastAddresses, parseHello, PORT };
