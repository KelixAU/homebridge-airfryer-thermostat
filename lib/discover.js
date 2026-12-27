'use strict';

// Finds the air fryer in the existing homebridge-miot platform config, so the
// device token never has to be copied into this plugin's config or a chat.

const fs = require('fs');

const TOKEN_RE = /^[0-9a-fA-F]{32}$/;

function readConfig(configPath) {
  const raw = fs.readFileSync(configPath, 'utf8');
  return JSON.parse(raw);
}

function collectMiotDevices(config) {
  const platforms = Array.isArray(config.platforms) ? config.platforms : [];
  const devices = [];
  for (const platform of platforms) {
    if (!platform || typeof platform.platform !== 'string') {
      continue;
    }
    if (!platform.platform.toLowerCase().includes('miot')) {
      continue;
    }
    if (!Array.isArray(platform.devices)) {
      continue;
    }
    for (const device of platform.devices) {
      if (!device || typeof device !== 'object') {
        continue;
      }
      if (typeof device.token !== 'string' || !TOKEN_RE.test(device.token)) {
        continue;
      }
      if (typeof device.ip !== 'string' || !device.ip) {
        continue;
      }
      devices.push(device);
    }
  }
  return devices;
}

function describe(device) {
  const model = typeof device.model === 'string' ? device.model : 'unknown model';
  return `"${device.name || 'unnamed'}" at ${device.ip} (${model})`;
}

/**
 * Looks for the fryer among the homebridge-miot devices.
 *
 * want: { ip?, name?, model? } - any of them narrows the search.
 * Returns { name, ip, token, deviceId, model } or throws an Error whose message
 * is safe to log (it never contains a token).
 */
function findFryerInMiotConfig(configPath, want = {}) {
  let config;
  try {
    config = readConfig(configPath);
  } catch (err) {
    throw new Error(`Could not read ${configPath}: ${err.message}`);
  }

  const devices = collectMiotDevices(config);
  if (devices.length === 0) {
    throw new Error(
      'No devices with an ip and token were found in the homebridge-miot platform config. ' +
      'Add the air fryer to homebridge-miot first, or set "ip" and "token" in this plugin\'s config.');
  }

  const fryers = devices.filter((device) =>
    typeof device.model === 'string' && /fryer/i.test(device.model));

  let candidates = fryers.length > 0 ? fryers : devices;

  if (want.ip) {
    candidates = candidates.filter((device) => device.ip === want.ip);
  }
  if (want.name) {
    candidates = candidates.filter((device) => device.name === want.name);
  }
  if (want.model) {
    candidates = candidates.filter((device) => device.model === want.model);
  }

  if (candidates.length === 0) {
    throw new Error(
      `No homebridge-miot device matched ${JSON.stringify(want)}. ` +
      `Devices in the config: ${devices.map(describe).join(', ')}.`);
  }
  if (candidates.length > 1) {
    throw new Error(
      `More than one device matched: ${candidates.map(describe).join(', ')}. ` +
      'Set "ip" for this air fryer in the plugin config.');
  }

  const device = candidates[0];
  return {
    name: device.name || 'Air Fryer',
    ip: device.ip,
    token: device.token,
    deviceId: device.deviceId ? String(device.deviceId) : null,
    model: device.model || null,
  };
}

module.exports = { findFryerInMiotConfig, collectMiotDevices };
