'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const hap = require('hap-nodejs');
const { MiioClient } = require('../lib/miioClient.js');
const { findFryerInMiotConfig } = require('../lib/discover.js');
const Platform = require('../lib/fryerPlatform.js');
const { MockFryer } = require('./mockMiioDevice.js');

const TOKEN = '0123456789abcdef0123456789abcdef';
const PORT = 54322;
const ADDRESS = '127.0.0.1';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok   ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`FAIL ${name}`);
    console.log(`     ${err && err.message}`);
  }
}

function makeLog() {
  const lines = [];
  const record = (level) => (...args) => {
    lines.push(`${level} ${args.map(String).join(' ')}`);
  };
  return {
    lines,
    log: {
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      debug: record('debug'),
    },
  };
}

function writeHomebridgeConfig(devices) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-fryer-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({
    bridge: { name: 'Test' },
    platforms: [{ platform: 'miot', name: 'Homebridge Miot', devices }],
  }, null, 2));
  return file;
}

const PURIFIER = {
  name: 'Living Room Air Purifier',
  ip: '192.168.4.38',
  token: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  model: 'zhimi.airp.vb4',
};

const FRYER = {
  name: 'Air Fryer',
  ip: ADDRESS,
  token: TOKEN,
  deviceId: '753537895',
  model: 'xiaomi.fryer.jl12',
};

function makeApi(configPath) {
  const handlers = {};
  const registered = [];
  const unregistered = [];
  return {
    hap,
    platformAccessory: hap.Accessory,
    user: { configPath: () => configPath },
    on: (event, fn) => {
      handlers[event] = fn;
    },
    registerPlatformAccessories: (plugin, platform, accessories) => {
      registered.push(...accessories);
    },
    unregisterPlatformAccessories: (plugin, platform, accessories) => {
      unregistered.push(...accessories);
    },
    handlers,
    registered,
    unregistered,
  };
}

async function startPlatform(config, configPath) {
  const { lines, log } = makeLog();
  const api = makeApi(configPath);
  const platform = new Platform(log, config, api);
  await platform.start();
  await sleep(400);
  return { platform, api, lines, log };
}

function thermostatOf(accessory) {
  return accessory.getService(hap.Service.Thermostat);
}

function timerOf(accessory) {
  return accessory.getServiceById(hap.Service.Lightbulb, 'timer');
}

async function setCharacteristic(characteristic, value) {
  return characteristic.handleSetRequest(value, null, {});
}

(async () => {
  /*----------========== DISCOVERY ==========----------*/

  await test('discovery picks the air fryer out of the homebridge-miot config', async () => {
    const configPath = writeHomebridgeConfig([PURIFIER, FRYER]);
    const found = findFryerInMiotConfig(configPath, {});
    assert.equal(found.ip, ADDRESS);
    assert.equal(found.model, 'xiaomi.fryer.jl12');
    assert.equal(found.deviceId, '753537895');
    assert.equal(found.token, TOKEN);
  });

  await test('discovery refuses to guess between two air fryers', async () => {
    const configPath = writeHomebridgeConfig([
      FRYER,
      { ...FRYER, name: 'Second Fryer', ip: '127.0.0.2' },
    ]);
    assert.throws(() => findFryerInMiotConfig(configPath, {}), /Could not tell which homebridge-miot device/);
    const picked = findFryerInMiotConfig(configPath, { ip: '127.0.0.2' });
    assert.equal(picked.name, 'Second Fryer');
  });

  await test('discovery says plainly when there is nothing to use', async () => {
    const configPath = writeHomebridgeConfig([]);
    assert.throws(() => findFryerInMiotConfig(configPath, {}), /No devices with an ip and token/);
  });

  await test('a configured ip overrides a stale ip in the homebridge-miot config', async () => {
    const configPath = writeHomebridgeConfig([{ ...FRYER, ip: '127.0.0.9' }]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform, api } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT }],
    }, configPath);
    try {
      assert.equal(api.registered.length, 2);
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      assert.equal(thermostatOf(top).getCharacteristic(hap.Characteristic.TargetTemperature).value, 180);
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('a config that matches nothing leaves the existing thermostats alone', async () => {
    const configPath = writeHomebridgeConfig([
      { ...FRYER, name: 'Fryer One', ip: '127.0.0.7' },
      { ...FRYER, name: 'Fryer Two', ip: '127.0.0.8' },
    ]);
    const { lines, log } = makeLog();
    const api = makeApi(configPath);
    const platform = new Platform(log, {
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: '127.0.0.99' }],
    }, api);
    const cached = new hap.Accessory('Air Fryer Top', 'aaaaaaaa-0000-4000-8000-000000000001');
    platform.configureAccessory(cached);
    await platform.start();
    await sleep(200);
    assert.equal(api.registered.length, 0, 'nothing new registered');
    assert.equal(api.unregistered.length, 0, 'nothing removed');
    assert.ok(lines.some((line) => /Leaving the existing thermostats alone/.test(line)));
    platform.stop();
  });

  /*----------========== PROTOCOL ==========----------*/

  await test('the client reads both baskets, their status and their timers', async () => {
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const client = new MiioClient({ address: ADDRESS, token: TOKEN, port: PORT });
    try {
      const values = await client.readProperties([
        { siid: 6, piid: 6 },
        { siid: 7, piid: 6 },
        { siid: 2, piid: 26 },
        { siid: 6, piid: 4 },
        { siid: 7, piid: 4 },
      ]);
      assert.equal(values.get('6:6').value, 180);
      assert.equal(values.get('7:6').value, 200);
      assert.equal(values.get('2:26').value, 1);
      assert.equal(values.get('6:4').value, 15);
      assert.equal(values.get('7:4').value, 25);
    } finally {
      client.close();
      await mock.stop();
    }
  });

  await test('the client writes a target temperature and a target time', async () => {
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const client = new MiioClient({ address: ADDRESS, token: TOKEN, port: PORT });
    try {
      await client.writeProperty({ siid: 6, piid: 6, value: 195 });
      await client.writeProperty({ siid: 7, piid: 4, value: 40 });
      assert.equal(mock.state.top, 195);
      assert.equal(mock.state.bottomTime, 40);
      assert.equal(mock.state.topTime, 15, 'writing the top temperature must not touch the bottom timer');
    } finally {
      client.close();
      await mock.stop();
    }
  });

  await test('the client surfaces a device refusal with its code', async () => {
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    mock.failWrites = { code: -704220043, message: 'device is not ready' };
    const client = new MiioClient({ address: ADDRESS, token: TOKEN, port: PORT });
    try {
      await assert.rejects(
        () => client.writeProperty({ siid: 6, piid: 6, value: 200 }),
        (err) => err.code === -704220043 && /not ready/.test(err.message));
    } finally {
      client.close();
      await mock.stop();
    }
  });

  await test('the client times out when the device stops answering', async () => {
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const client = new MiioClient({ address: ADDRESS, token: TOKEN, port: PORT });
    try {
      await client.handshake();
      mock.silentAfterHandshake = true;
      await assert.rejects(
        () => client.readProperties([{ siid: 6, piid: 6 }]),
        (err) => err.code === 'timeout');
    } finally {
      client.close();
      await mock.stop();
    }
  });

  await test('the client rejects a malformed token', async () => {
    assert.throws(() => new MiioClient({ address: ADDRESS, token: 'nope' }), /32 hex characters/);
  });

  /*----------========== PLATFORM ==========----------*/

  await test('the platform exposes two thermostats with the fryer values', async () => {
    const configPath = writeHomebridgeConfig([PURIFIER, FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform, api } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT }],
    }, configPath);
    try {
      assert.equal(api.registered.length, 2, 'two accessories');
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      const bottom = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Bottom');
      assert.ok(top && bottom);

      const topThermostat = thermostatOf(top);
      assert.equal(topThermostat.getCharacteristic(hap.Characteristic.TargetTemperature).value, 180);
      assert.equal(topThermostat.getCharacteristic(hap.Characteristic.CurrentTemperature).value, 180);
      assert.equal(thermostatOf(bottom).getCharacteristic(hap.Characteristic.TargetTemperature).value, 200);

      const targetProps = topThermostat.getCharacteristic(hap.Characteristic.TargetTemperature).props;
      assert.equal(targetProps.minValue, 40);
      assert.equal(targetProps.maxValue, 230);
      assert.equal(targetProps.minStep, 5);
      assert.equal(top.category, hap.Categories.THERMOSTAT);
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('the platform exposes a time control per drawer', async () => {
    const configPath = writeHomebridgeConfig([FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform, api } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT, startControl: 'switch' }],
    }, configPath);
    try {
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      const timer = timerOf(top);
      assert.ok(timer, 'a timer control exists');
      assert.equal(timer.getCharacteristic(hap.Characteristic.Brightness).value, 15);
      assert.equal(timer.getCharacteristic(hap.Characteristic.On).value, true);
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('read only by default: a change is refused and nothing is written', async () => {
    const configPath = writeHomebridgeConfig([FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform, api, lines } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT, startControl: 'switch' }],
    }, configPath);
    try {
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      const target = thermostatOf(top).getCharacteristic(hap.Characteristic.TargetTemperature);
      await assert.rejects(() => setCharacteristic(target, 190));
      await assert.rejects(() => setCharacteristic(
        timerOf(top).getCharacteristic(hap.Characteristic.Brightness), 30));

      const writes = mock.requests.filter((request) => request.method === 'set_properties');
      assert.equal(writes.length, 0, 'no set_properties reached the device');
      assert.equal(mock.state.top, 180);
      assert.ok(lines.some((line) => /not writing 190°C/.test(line)));
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('with writes on, a temperature and a timer change reach the device', async () => {
    const configPath = writeHomebridgeConfig([FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform, api } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT, allowWrites: true, startControl: 'switch' }],
    }, configPath);
    try {
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      const thermostat = thermostatOf(top);

      const started = Date.now();
      await setCharacteristic(
        thermostat.getCharacteristic(hap.Characteristic.TargetTemperature), 195);
      assert.ok(Date.now() - started < 250, 'the write handler answers HomeKit without waiting for the device');
      await sleep(1200);
      assert.equal(mock.state.top, 195);
      assert.equal(thermostat.getCharacteristic(hap.Characteristic.TargetTemperature).value, 195);
      assert.equal(thermostat.getCharacteristic(hap.Characteristic.CurrentTemperature).value, 195);

      await setCharacteristic(
        timerOf(top).getCharacteristic(hap.Characteristic.Brightness), 30);
      await sleep(1200);
      assert.equal(mock.state.topTime, 30);
      assert.equal(timerOf(top).getCharacteristic(hap.Characteristic.Brightness).value, 30);
      assert.equal(mock.state.bottomTime, 25, 'the other drawer is untouched');
      assert.equal(mock.state.bottom, 200, 'temperatures are untouched by a timer write');
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('temperatures snap to the step and stay inside the range', async () => {
    const configPath = writeHomebridgeConfig([FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT, allowWrites: true, maxMinutes: 45 }],
    }, configPath);
    try {
      const entry = platform.entries[0];
      assert.equal(platform.normaliseTemperature(entry, 183), 185);
      assert.equal(platform.normaliseTemperature(entry, 500), 230);
      assert.equal(platform.normaliseTemperature(entry, 10), 40);
      assert.equal(platform.normaliseMinutes(entry, 90), 45);
      assert.equal(platform.normaliseMinutes(entry, -5), 0);
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('the device token never appears in the log', async () => {
    const configPath = writeHomebridgeConfig([FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    mock.failWrites = { code: -704220043, message: 'device is not ready' };
    const { platform, api, lines } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT, allowWrites: true }],
    }, configPath);
    try {
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      await setCharacteristic(
        thermostatOf(top).getCharacteristic(hap.Characteristic.TargetTemperature), 200);
      await sleep(1500);
      assert.ok(lines.some((line) => /could not set 200/.test(line)), 'the refusal was logged');
      for (const line of lines) {
        assert.ok(!line.toLowerCase().includes(TOKEN), `log line leaked the token: ${line}`);
      }
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('the start switch starts and stops one drawer', async () => {
    const configPath = writeHomebridgeConfig([FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform, api } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT, allowWrites: true, startControl: 'switch' }],
    }, configPath);
    try {
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      const start = top.getServiceById(hap.Service.Switch, 'start');
      assert.ok(start, 'a start switch exists');
      assert.equal(start.getCharacteristic(hap.Characteristic.On).value, false);

      await setCharacteristic(start.getCharacteristic(hap.Characteristic.On), true);
      await sleep(1500);
      assert.equal(mock.state.topStatus, 3, 'the top drawer is cooking');
      assert.equal(mock.state.bottomStatus, 1, 'the bottom drawer is untouched');
      assert.deepEqual(
        mock.actions.map((action) => `${action.siid}:${action.aiid}`), ['6:1']);
      assert.equal(start.getCharacteristic(hap.Characteristic.On).value, true);

      await setCharacteristic(start.getCharacteristic(hap.Characteristic.On), false);
      await sleep(1500);
      assert.equal(mock.state.topStatus, 1, 'the top drawer stopped');
      assert.deepEqual(
        mock.actions.map((action) => `${action.siid}:${action.aiid}`), ['6:1', '6:2']);
      assert.equal(start.getCharacteristic(hap.Characteristic.On).value, false);
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('the start switch refuses when writes are off', async () => {
    const configPath = writeHomebridgeConfig([FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform, api } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT, startControl: 'switch' }],
    }, configPath);
    try {
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      const start = top.getServiceById(hap.Service.Switch, 'start');
      await assert.rejects(() => setCharacteristic(start.getCharacteristic(hap.Characteristic.On), true));
      assert.equal(mock.actions.length, 0);
      assert.equal(mock.state.topStatus, 1);
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('the valve shows the time and starts and stops the drawer', async () => {
    const configPath = writeHomebridgeConfig([FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform, api } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT, allowWrites: true }],
    }, configPath);
    try {
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      const valve = top.getServiceById(hap.Service.Valve, 'cook');
      assert.ok(valve, 'a valve exists');
      assert.equal(top.getServiceById(hap.Service.Switch, 'start'), undefined, 'no separate start switch');
      assert.equal(top.getServiceById(hap.Service.Lightbulb, 'timer'), undefined, 'no brightness slider');

      assert.equal(valve.getCharacteristic(hap.Characteristic.Active).value, 0);
      assert.equal(valve.getCharacteristic(hap.Characteristic.SetDuration).value, 900);

      await setCharacteristic(valve.getCharacteristic(hap.Characteristic.SetDuration), 1800);
      await sleep(1500);
      assert.equal(mock.state.topTime, 30, 'thirty minutes written to the top drawer');
      assert.equal(mock.state.bottomTime, 25, 'the other drawer is untouched');

      await setCharacteristic(valve.getCharacteristic(hap.Characteristic.Active), 1);
      await sleep(1800);
      assert.equal(mock.state.topStatus, 3);
      assert.deepEqual(mock.actions.map((action) => `${action.siid}:${action.aiid}`), ['6:1']);
      assert.equal(valve.getCharacteristic(hap.Characteristic.Active).value, 1);
      assert.equal(valve.getCharacteristic(hap.Characteristic.RemainingDuration).value, 1800);

      await setCharacteristic(valve.getCharacteristic(hap.Characteristic.Active), 0);
      await sleep(1800);
      assert.equal(mock.state.topStatus, 1);
      assert.deepEqual(mock.actions.map((action) => `${action.siid}:${action.aiid}`), ['6:1', '6:2']);
      assert.equal(valve.getCharacteristic(hap.Characteristic.Active).value, 0);
      assert.equal(valve.getCharacteristic(hap.Characteristic.RemainingDuration).value, 0);
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('the valve refuses when writes are off', async () => {
    const configPath = writeHomebridgeConfig([FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform, api } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT }],
    }, configPath);
    try {
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      const valve = top.getServiceById(hap.Service.Valve, 'cook');
      await assert.rejects(() => setCharacteristic(valve.getCharacteristic(hap.Characteristic.Active), 1));
      assert.equal(mock.actions.length, 0);
      assert.equal(mock.requests.filter((request) => request.method === 'set_properties').length, 0);
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  await test('a repeated start within a second only fires once', async () => {
    const configPath = writeHomebridgeConfig([FRYER]);
    const mock = await new MockFryer({ token: TOKEN, port: PORT }).start();
    const { platform, api } = await startPlatform({
      platform: 'AirFryerThermostat',
      name: 'Air Fryer Thermostats',
      fryers: [{ ip: ADDRESS, port: PORT, allowWrites: true }],
    }, configPath);
    try {
      const top = api.registered.find((accessory) => accessory.displayName === 'Air Fryer Top');
      const active = top.getServiceById(hap.Service.Valve, 'cook').getCharacteristic(hap.Characteristic.Active);
      await setCharacteristic(active, 1);
      await setCharacteristic(active, 1);
      await setCharacteristic(active, 1);
      await sleep(2000);
      assert.deepEqual(mock.actions.map((action) => `${action.siid}:${action.aiid}`), ['6:1'],
        'one start action, not three');
      assert.equal(mock.state.topStatus, 3);
    } finally {
      platform.stop();
      await mock.stop();
    }
  });

  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  // Sockets and intervals in the harness can outlive the assertions.
  process.exit(failed.length > 0 ? 1 : 0);
})();
