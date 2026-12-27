#!/usr/bin/env node
'use strict';

// Reports whether the air fryer answers on the local network.
// Run on the Homebridge machine:  node scripts/diagnose.js [/path/to/config.json]
// It never prints the device token.

const dgram = require('dgram');
const { findFryerInMiotConfig } = require('../lib/discover.js');
const { discover, PORT } = require('../lib/discovery.js');
const { MiioClient } = require('../lib/miioClient.js');

const HELLO = Buffer.from('21310020' + 'ff'.repeat(28), 'hex');
const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function hello(address, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const done = (result) => {
      clearTimeout(timer);
      try {
        socket.close();
      } catch (err) {
        // already closed
      }
      resolve(result);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    socket.on('error', () => done(null));
    socket.on('message', (msg, rinfo) => {
      if (msg.length === 32 && msg.readUInt16BE(0) === 0x2131) {
        done({ address: rinfo.address, deviceId: String(msg.readUInt32BE(8)) });
      }
    });
    socket.bind(0, '0.0.0.0', () => {
      socket.send(HELLO, PORT, address, () => {});
    });
  });
}

(async () => {
  const configPath = process.argv[2] || '/var/lib/homebridge/config.json';
  let found;
  try {
    found = findFryerInMiotConfig(configPath, {});
  } catch (err) {
    console.log(`Could not find the fryer in ${configPath}: ${err.message}`);
    process.exit(1);
  }

  console.log(`Config says: ${found.name} at ${found.ip}, device id ${found.deviceId || 'unknown'}.`);

  const reply = await hello(found.ip);
  console.log(reply
    ? `Hello at ${found.ip}: answered (device id ${reply.deviceId}).`
    : `Hello at ${found.ip}: no answer after 3s.`);

  const devices = await discover({ timeoutMs: 3000 });
  console.log(devices.length
    ? `Discovery: ${devices.map((device) => `${device.deviceId} at ${device.address}`).join(', ')}.`
    : 'Discovery: nothing answered on this network.');

  const client = new MiioClient({ address: found.ip, token: found.token, log: quiet });
  try {
    const values = await client.readProperties([{ siid: 6, piid: 6 }, { siid: 7, piid: 6 }]);
    console.log(`Authenticated read: top ${values.get('6:6') && values.get('6:6').value} C, ` +
      `bottom ${values.get('7:6') && values.get('7:6').value} C.`);
  } catch (err) {
    console.log(`Authenticated read failed: ${err.message}${err.code ? ` (${err.code})` : ''}.`);
  } finally {
    client.close();
  }

  process.exit(0);
})();
