'use strict';

const path = require('path');

const { FryerDevice, TOP_SIID, BOTTOM_SIID } = require('./fryerDevice.js');
const { findFryerInMiotConfig } = require('./discover.js');
const { discover } = require('./discovery.js');

const PLUGIN_NAME = 'homebridge-airfryer-thermostat';
const PLATFORM_NAME = 'AirFryerThermostat';

const DRAWERS = [
  { key: 'top', siid: TOP_SIID, suffix: 'Top' },
  { key: 'bottom', siid: BOTTOM_SIID, suffix: 'Bottom' },
];

const DEFAULTS = {
  minTemp: 40,
  maxTemp: 230,
  step: 5,
  pollIntervalSeconds: 30,
  allowWrites: false,
  showTimers: true,
  showStart: true,
  startControl: 'valve',
  maxMinutes: 60,
};

const numberOr = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

class AirFryerThermostatPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.api = api;
    this.config = config || {};
    this.accessories = [];
    this.entries = [];
    this.timers = new Set();

    if (!api) {
      return;
    }

    this.api.on('didFinishLaunching', () => {
      this.start().catch((err) => {
        this.log.error(`Air fryer thermostats did not start: ${err.message}`);
      });
    });
    this.api.on('shutdown', () => this.stop());
  }

  configureAccessory(accessory) {
    this.accessories.push(accessory);
  }

  /*----------========== SETUP ==========----------*/

  fryerConfigs() {
    if (Array.isArray(this.config.fryers) && this.config.fryers.length > 0) {
      return this.config.fryers;
    }
    return [{}];
  }

  configPath() {
    const user = this.api && this.api.user;
    if (user && typeof user.configPath === 'function') {
      return user.configPath();
    }
    if (user && typeof user.storagePath === 'function') {
      return path.join(user.storagePath(), 'config.json');
    }
    throw new Error('Could not work out where the Homebridge config.json lives');
  }

  resolveDevice(config) {
    const wants = {
      ip: typeof config.ip === 'string' && config.ip ? config.ip : undefined,
      name: typeof config.name === 'string' && config.name ? config.name : undefined,
      model: typeof config.model === 'string' && config.model ? config.model : undefined,
    };

    if (wants.ip && typeof config.token === 'string' && config.token) {
      return {
        name: config.name || 'Air Fryer',
        ip: wants.ip,
        token: config.token,
        deviceId: config.deviceId ? String(config.deviceId) : null,
        model: wants.model || null,
      };
    }

    const found = findFryerInMiotConfig(this.configPath(), wants);
    if (typeof config.token === 'string' && config.token) {
      found.token = config.token;
    }
    if (wants.name) {
      found.name = wants.name;
    }
    if (wants.ip && wants.ip !== found.ip) {
      this.log.info(
        `Using the ip in this plugin's config (${wants.ip}) rather than the one homebridge-miot has (${found.ip}).`);
      found.ip = wants.ip;
    }
    this.log.info(
      `Found ${found.name} at ${found.ip} in the homebridge-miot config` +
      `${found.model ? ` (${found.model})` : ''}.`);
    return found;
  }

  options(config) {
    const minTemp = numberOr(config.minTemp, DEFAULTS.minTemp);
    const maxTemp = Math.max(minTemp + 1, numberOr(config.maxTemp, DEFAULTS.maxTemp));
    const step = Math.max(0.5, numberOr(config.step, DEFAULTS.step));
    const pollIntervalSeconds = clamp(
      numberOr(config.pollIntervalSeconds, DEFAULTS.pollIntervalSeconds), 5, 3600);
    return {
      minTemp,
      maxTemp,
      step,
      pollIntervalMs: pollIntervalSeconds * 1000,
      allowWrites: config.allowWrites === true,
      showTimers: config.showTimers !== false,
      showStart: config.showStart !== false,
      startControl: config.startControl === 'switch' ? 'switch' : 'valve',
      maxMinutes: clamp(numberOr(config.maxMinutes, DEFAULTS.maxMinutes), 1, 100),
    };
  }

  drawerName(config, fryerName, drawer) {
    const custom = drawer.key === 'top' ? config.topName : config.bottomName;
    if (typeof custom === 'string' && custom.trim()) {
      return custom.trim();
    }
    return `${fryerName} ${drawer.suffix}`;
  }

  async start() {
    const keep = new Set();
    let unresolved = false;

    for (const config of this.fryerConfigs()) {
      let resolved;
      try {
        resolved = this.resolveDevice(config);
      } catch (err) {
        this.log.error(err.message);
        unresolved = true;
        continue;
      }
      if (!resolved) {
        continue;
      }

      const options = this.options(config);
      const entry = {
        name: resolved.name,
        address: resolved.ip,
        deviceId: resolved.deviceId ? String(resolved.deviceId) : null,
        options,
        device: new FryerDevice({
          name: resolved.name,
          address: resolved.ip,
          token: resolved.token,
          log: this.log,
          port: Number.isFinite(Number(config.port)) ? Number(config.port) : undefined,
        }),
        services: new Map(),
        failures: 0,
        polling: false,
      };

      for (const drawer of DRAWERS) {
        const displayName = this.drawerName(config, resolved.name, drawer);
        const accessory = this.accessoryFor(resolved, drawer, displayName);
        keep.add(accessory.UUID);
        const service = this.setupService(accessory, drawer, displayName, entry);
        entry.services.set(drawer.key, {
          accessory,
          service: service.thermostat,
          timer: service.timer,
          start: service.start,
          valve: service.valve,
          pending: null,
          state: { target: null, time: null, left: null, cooking: false },
        });
      }

      this.log.info(
        `${entry.name}: ${options.allowWrites ? 'temperature and time are settable' : 'read only for now'} ` +
        `(${options.minTemp}-${options.maxTemp}°C, step ${options.step}°C, timer up to ${options.maxMinutes} min).`);
      if (!options.allowWrites) {
        this.log.info(
          'Changes from the Home app are refused until "allowWrites": true is set in the plugin config.');
      }

      this.entries.push(entry);
      this.poll(entry);
      const timer = setInterval(() => this.poll(entry), options.pollIntervalMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      this.timers.add(timer);
    }

    if (unresolved) {
      // A config mistake must not delete his tiles; leave them in place.
      this.log.warn('Leaving the existing thermostats alone until the config points at the air fryer again.');
      return;
    }

    const stale = this.accessories.filter((accessory) => !keep.has(accessory.UUID));
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      this.log.info(
        `Removed ${stale.length} thermostat${stale.length === 1 ? '' : 's'} that are no longer configured.`);
      this.accessories = this.accessories.filter((accessory) => keep.has(accessory.UUID));
    }
  }

  accessoryFor(device, drawer, displayName) {
    const key = device.deviceId || device.ip;
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${key}:${drawer.key}`);
    let accessory = this.accessories.find((candidate) => candidate.UUID === uuid);

    if (!accessory) {
      accessory = new this.api.platformAccessory(displayName, uuid);
      if (!accessory.context) {
        accessory.context = {};
      }
      accessory.context.airFryerThermostat = { key, drawer: drawer.key };
      if ('category' in accessory) {
        accessory.category = this.api.hap.Categories.THERMOSTAT;
      }
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.push(accessory);
    } else if (accessory.displayName !== displayName) {
      if (typeof accessory.updateDisplayName === 'function') {
        accessory.updateDisplayName(displayName);
      } else {
        accessory.displayName = displayName;
      }
    }

    return accessory;
  }

  setupService(accessory, drawer, displayName, entry) {
    const { Service, Characteristic } = this.api.hap;
    const options = entry.options;

    const information = accessory.getService(Service.AccessoryInformation);
    if (information) {
      information
        .setCharacteristic(Characteristic.Manufacturer, 'Xiaomi')
        .setCharacteristic(Characteristic.Model, 'xiaomi.fryer.jl12')
        .setCharacteristic(Characteristic.SerialNumber, `${drawer.key}-basket`);
    }

    const thermostat = accessory.getService(Service.Thermostat)
      || accessory.addService(Service.Thermostat, displayName);
    thermostat.setCharacteristic(Characteristic.Name, displayName);

    thermostat.getCharacteristic(Characteristic.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 300, minStep: 0.1 })
      .onGet(() => this.currentTemperature(entry, drawer.key));

    const targetCharacteristic = thermostat.getCharacteristic(Characteristic.TargetTemperature);
    // Seed a legal value before narrowing the range: the service starts at 10°C,
    // which is below an air fryer's range.
    targetCharacteristic.value = options.minTemp;
    targetCharacteristic
      .setProps({ minValue: options.minTemp, maxValue: options.maxTemp, minStep: options.step })
      .onGet(() => this.targetTemperature(entry, drawer.key))
      .onSet((value) => this.onTargetTemperature(entry, drawer, value));

    thermostat.getCharacteristic(Characteristic.CurrentHeatingCoolingState)
      .setProps({
        validValues: [
          Characteristic.CurrentHeatingCoolingState.OFF,
          Characteristic.CurrentHeatingCoolingState.HEAT,
        ],
      })
      .onGet(() => this.currentMode(entry, drawer.key));

    thermostat.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({
        validValues: [
          Characteristic.TargetHeatingCoolingState.OFF,
          Characteristic.TargetHeatingCoolingState.HEAT,
          Characteristic.TargetHeatingCoolingState.AUTO,
        ],
      })
      .onGet(() => Characteristic.TargetHeatingCoolingState.HEAT)
      .onSet(() => {
        // Deliberately no device effect: this thermostat never starts or stops
        // the fryer. Power stays on the existing Power switch.
      });

    thermostat.getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .setProps({ validValues: [Characteristic.TemperatureDisplayUnits.CELSIUS] })
      .updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);

    let valve = null;
    let start = null;
    let timer = null;

    if (options.startControl === 'valve') {
      // One control: open the valve to start that drawer for the chosen
      // duration, close it to cancel. Home fixes the choices at 5-60 minutes.
      const valveName = `${displayName} cook`;
      valve = accessory.getServiceById(Service.Valve, 'cook')
        || accessory.addService(Service.Valve, valveName, 'cook');
      valve.setCharacteristic(Characteristic.Name, valveName);
      valve.getCharacteristic(Characteristic.ValveType)
        .updateValue(Characteristic.ValveType.GENERIC_VALVE);
      valve.getCharacteristic(Characteristic.Active)
        .onGet(() => this.valveActive(entry, drawer.key))
        .onSet((value) => this.onValveActive(entry, drawer, value));
      valve.getCharacteristic(Characteristic.InUse)
        .onGet(() => this.valveActive(entry, drawer.key));
      const duration = valve.getCharacteristic(Characteristic.SetDuration);
      duration.value = 900;
      duration
        .setProps({ minValue: 300, maxValue: 3600, minStep: 60 })
        .onGet(() => this.setDuration(entry, drawer.key))
        .onSet((value) => this.onDuration(entry, drawer, value));
      valve.getCharacteristic(Characteristic.RemainingDuration)
        .setProps({ maxValue: 3600 })
        .onGet(() => this.remainingDuration(entry, drawer.key));
    } else if (options.showStart) {
      const startName = `${displayName} start`;
      start = accessory.getServiceById(Service.Switch, 'start')
        || accessory.addService(Service.Switch, startName, 'start');
      start.setCharacteristic(Characteristic.Name, startName);
      start.getCharacteristic(Characteristic.On)
        .onGet(() => this.currentMode(entry, drawer.key) === Characteristic.CurrentHeatingCoolingState.HEAT)
        .onSet((value) => this.onStart(entry, drawer, value));
    }

    if (options.startControl !== 'valve' && options.showTimers) {
      const timerName = `${displayName} time`;
      timer = accessory.getServiceById(Service.Lightbulb, 'timer')
        || accessory.addService(Service.Lightbulb, timerName, 'timer');
      timer.setCharacteristic(Characteristic.Name, timerName);
      timer.getCharacteristic(Characteristic.On)
        .onGet(() => this.timerOn(entry, drawer.key))
        .onSet(() => {
          // Only the brightness carries the minutes; the switch has no effect.
        });
      timer.getCharacteristic(Characteristic.Brightness)
        .setProps({ minValue: 0, maxValue: 100, minStep: 1 })
        .onGet(() => this.timerMinutes(entry, drawer.key))
        .onSet((value) => this.onTimer(entry, drawer, value));
    }

    return { thermostat, timer, start, valve };
  }

  /*----------========== VALUES ==========----------*/

  stateOf(entry, key) {
    const service = entry.services.get(key);
    return service ? service.state : { target: null, time: null, cooking: false };
  }

  currentTemperature(entry, key) {
    const state = this.stateOf(entry, key);
    return typeof state.target === 'number' ? state.target : entry.options.minTemp;
  }

  targetTemperature(entry, key) {
    const state = this.stateOf(entry, key);
    return typeof state.target === 'number' ? state.target : entry.options.minTemp;
  }

  currentMode(entry, key) {
    const { Characteristic } = this.api.hap;
    const state = this.stateOf(entry, key);
    return state.cooking
      ? Characteristic.CurrentHeatingCoolingState.HEAT
      : Characteristic.CurrentHeatingCoolingState.OFF;
  }

  valveActive(entry, key) {
    const state = this.stateOf(entry, key);
    return state.cooking;
  }

  setDuration(entry, key) {
    const state = this.stateOf(entry, key);
    const minutes = typeof state.time === 'number' ? state.time : 15;
    return clamp(Math.round(minutes * 60), 300, 3600);
  }

  remainingDuration(entry, key) {
    const state = this.stateOf(entry, key);
    if (!state.cooking || typeof state.left !== 'number') {
      return 0;
    }
    return clamp(Math.round(state.left * 60), 0, 3600);
  }

  onValveActive(entry, drawer, value) {
    const { HapStatusError, HAPStatus } = this.api.hap;
    if (!entry.options.allowWrites) {
      this.log.warn(
        `[${entry.name}] ${drawer.suffix}: not ${value ? 'starting' : 'stopping'}. Writes are off until ` +
        '"allowWrites": true is set in the plugin config.');
      return Promise.reject(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    }

    const service = entry.services.get(drawer.key);
    const now = Date.now();
    if (service && service.lastValveValue === value && now - service.lastValveWrite < 3000) {
      // Home can repeat the same write within a second; one start is enough.
      this.log.debug(
        `[${entry.name}] ${drawer.suffix}: ignoring a repeated ${value ? 'start' : 'stop'} ` +
        `(${now - service.lastValveWrite} ms after the last one).`);
      return undefined;
    }
    if (service) {
      service.lastValveWrite = now;
      service.lastValveValue = value;
    }
    const queued = service && service.pending ? service.pending.catch(() => {}) : Promise.resolve();

    this.log.warn(
      `[${entry.name}] ${drawer.suffix}: ${value ? 'starting a cook with the settings on the fryer' : 'cancelling the cook'}.`);

    queued
      .then(() => (value ? entry.device.startCooking(drawer.siid) : entry.device.cancelCooking(drawer.siid)))
      .then((state) => this.applyState(entry, state))
      .catch((err) => {
        const suffix = typeof err.code === 'number' ? ` (device code ${err.code})` : '';
        this.log.warn(
          `[${entry.name}] ${drawer.suffix}: could not ${value ? 'start' : 'cancel'} the cook: ${err.message}${suffix}`);
      });
    return undefined;
  }

  onDuration(entry, drawer, seconds) {
    const { HapStatusError, HAPStatus } = this.api.hap;
    const minutes = clamp(Math.round(Number(seconds) / 60), 1, entry.options.maxMinutes);
    if (!Number.isFinite(minutes)) {
      return Promise.reject(new HapStatusError(HAPStatus.INVALID_VALUE));
    }
    if (!entry.options.allowWrites) {
      this.log.warn(
        `[${entry.name}] ${drawer.suffix}: not writing ${minutes} min. Writes are off until ` +
        '"allowWrites": true is set in the plugin config.');
      return Promise.reject(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    }

    const service = entry.services.get(drawer.key);
    const work = entry.device.setTargetTime(drawer.siid, minutes)
      .then((state) => this.applyState(entry, state))
      .catch((err) => {
        const suffix = typeof err.code === 'number' ? ` (device code ${err.code})` : '';
        this.log.warn(`[${entry.name}] ${drawer.suffix}: could not set ${minutes} min: ${err.message}${suffix}`);
      });
    if (service) {
      service.pending = work;
    }
    return undefined;
  }

  timerOn(entry, key) {
    const state = this.stateOf(entry, key);
    return typeof state.time === 'number' && state.time > 0;
  }

  timerMinutes(entry, key) {
    const state = this.stateOf(entry, key);
    if (typeof state.time !== 'number') {
      return 0;
    }
    return clamp(Math.round(state.time), 0, 100);
  }

  /*----------========== WRITES ==========----------*/

  normaliseTemperature(entry, value) {
    const { minTemp, maxTemp, step } = entry.options;
    const stepped = Math.round(value / step) * step;
    return Number(clamp(stepped, minTemp, maxTemp).toFixed(1));
  }

  normaliseMinutes(entry, value) {
    return clamp(Math.round(value), 0, entry.options.maxMinutes);
  }

  // HomeKit wants an answer quickly, and the device round-trip can take
  // seconds, so a real change is done in the background: reply now, log the
  // outcome, and let the next poll put the true value back.
  onTargetTemperature(entry, drawer, value) {
    if (!entry.options.allowWrites) {
      return this.setTargetTemperature(entry, drawer, value);
    }
    this.setTargetTemperature(entry, drawer, value).catch(() => {});
    return undefined;
  }

  // A real switch: on starts a cook with the settings already on the fryer, off
  // cancels it. He was told a stray tap or Siri can heat it unattended.
  onStart(entry, drawer, value) {
    const { HapStatusError, HAPStatus } = this.api.hap;
    const service = entry.services.get(drawer.key);
    const now = Date.now();
    if (service && service.lastValveValue === value && now - service.lastValveWrite < 3000) {
      return undefined;
    }
    if (service) {
      service.lastValveWrite = now;
      service.lastValveValue = value;
    }
    if (!entry.options.allowWrites) {
      this.log.warn(
        `[${entry.name}] ${drawer.suffix}: not switching ${value ? 'on' : 'off'}. Writes are off until ` +
        '"allowWrites": true is set in the plugin config.');
      return Promise.reject(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    }

    const work = value
      ? entry.device.startCooking(drawer.siid)
      : entry.device.cancelCooking(drawer.siid);
    this.log.warn(
      `[${entry.name}] ${drawer.suffix}: ${value ? 'starting a cook with the settings on the fryer' : 'cancelling the cook'}.`);

    work
      .then((state) => this.applyState(entry, state))
      .catch((err) => {
        const suffix = typeof err.code === 'number' ? ` (device code ${err.code})` : '';
        this.log.warn(
          `[${entry.name}] ${drawer.suffix}: could not ${value ? 'start' : 'cancel'} the cook: ${err.message}${suffix}`);
      });
    return undefined;
  }

  onTimer(entry, drawer, value) {
    if (!entry.options.allowWrites) {
      return this.setTimer(entry, drawer, value);
    }
    this.setTimer(entry, drawer, value).catch(() => {});
    return undefined;
  }

  async setTargetTemperature(entry, drawer, value) {
    const { HapStatusError, HAPStatus } = this.api.hap;
    const target = this.normaliseTemperature(entry, Number(value));

    if (!Number.isFinite(target)) {
      this.log.warn(`[${entry.name}] ${drawer.suffix}: ignored a temperature that was not a number.`);
      throw new HapStatusError(HAPStatus.INVALID_VALUE);
    }

    if (!entry.options.allowWrites) {
      this.log.warn(
        `[${entry.name}] ${drawer.suffix}: not writing ${target}°C. Writes are off until ` +
        '"allowWrites": true is set in the plugin config.');
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    this.log.info(`[${entry.name}] ${drawer.suffix}: setting the target temperature to ${target}°C.`);

    try {
      const updated = await entry.device.setTargetTemperature(drawer.siid, target);
      this.applyState(entry, updated);
      const readBack = this.stateOf(entry, drawer.key).target;
      if (typeof readBack === 'number' && Math.abs(readBack - target) > 0.01) {
        this.log.warn(
          `[${entry.name}] ${drawer.suffix}: the fryer reports ${readBack}°C after being set to ${target}°C.`);
      }
      return;
    } catch (err) {
      const suffix = typeof err.code === 'number' ? ` (device code ${err.code})` : '';
      this.log.warn(`[${entry.name}] ${drawer.suffix}: could not set ${target}°C: ${err.message}${suffix}`);
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  async setTimer(entry, drawer, value) {
    const { HapStatusError, HAPStatus } = this.api.hap;
    const minutes = this.normaliseMinutes(entry, Number(value));

    if (!Number.isFinite(minutes)) {
      this.log.warn(`[${entry.name}] ${drawer.suffix}: ignored a time that was not a number.`);
      throw new HapStatusError(HAPStatus.INVALID_VALUE);
    }

    if (!entry.options.allowWrites) {
      this.log.warn(
        `[${entry.name}] ${drawer.suffix}: not writing ${minutes} min. Writes are off until ` +
        '"allowWrites": true is set in the plugin config.');
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    this.log.info(`[${entry.name}] ${drawer.suffix}: setting the cooking time to ${minutes} min.`);

    try {
      const updated = await entry.device.setTargetTime(drawer.siid, minutes);
      this.applyState(entry, updated);
      const readBack = this.stateOf(entry, drawer.key).time;
      if (typeof readBack === 'number' && Math.abs(readBack - minutes) > 0.01) {
        this.log.warn(
          `[${entry.name}] ${drawer.suffix}: the fryer reports ${readBack} min after being set to ${minutes} min.`);
      }
      return;
    } catch (err) {
      const suffix = typeof err.code === 'number' ? ` (device code ${err.code})` : '';
      this.log.warn(`[${entry.name}] ${drawer.suffix}: could not set ${minutes} min: ${err.message}${suffix}`);
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  /*----------========== POLLING ==========----------*/

  applyState(entry, state) {
    const { Characteristic } = this.api.hap;
    if (!state) {
      return;
    }

    for (const drawer of DRAWERS) {
      const service = entry.services.get(drawer.key);
      if (!service) {
        continue;
      }
      const reading = state[drawer.key] || {};
      const status = typeof reading.status === 'number' ? reading.status : state.main;

      if (typeof reading.target === 'number' && reading.target > 0) {
        service.state.target = reading.target;
        service.service.updateCharacteristic(Characteristic.TargetTemperature, reading.target);
        service.service.updateCharacteristic(Characteristic.CurrentTemperature, reading.target);
      }

      if (typeof reading.time === 'number') {
        service.state.time = reading.time;
        if (service.timer) {
          service.timer.updateCharacteristic(Characteristic.Brightness, clamp(reading.time, 0, 100));
          service.timer.updateCharacteristic(Characteristic.On, reading.time > 0);
        }
      }

      if (typeof reading.left === 'number') {
        service.state.left = reading.left;
      }

      service.state.cooking = entry.device.isCooking(status);
      if (service.start) {
        service.start.updateCharacteristic(Characteristic.On, service.state.cooking);
      }
      if (service.valve) {
        service.valve.updateCharacteristic(Characteristic.Active, service.state.cooking ? 1 : 0);
        service.valve.updateCharacteristic(Characteristic.InUse, service.state.cooking ? 1 : 0);
        service.valve.updateCharacteristic(Characteristic.SetDuration, this.setDuration(entry, drawer.key));
        service.valve.updateCharacteristic(Characteristic.RemainingDuration, this.remainingDuration(entry, drawer.key));
      }
      service.service.updateCharacteristic(
        Characteristic.CurrentHeatingCoolingState,
        service.state.cooking
          ? Characteristic.CurrentHeatingCoolingState.HEAT
          : Characteristic.CurrentHeatingCoolingState.OFF);
    }
  }

  async poll(entry) {
    if (entry.polling) {
      return;
    }
    entry.polling = true;
    try {
      const state = await entry.device.read();
      entry.failures = 0;
      this.applyState(entry, state);
    } catch (err) {
      entry.failures += 1;
      const message = err.code === 'timeout'
        ? `no answer from ${entry.address} (the fryer drops off Wi-Fi when it is idle)`
        : err.message;
      if (entry.failures >= 2) {
        this.recoverAddress(entry);
      }
      if (entry.failures === 1 || entry.failures % 10 === 0) {
        this.log.warn(
          `[${entry.name}] ${message}. Retrying every ${Math.round(entry.options.pollIntervalMs / 1000)}s.`);
      } else {
        this.log.debug(`[${entry.name}] ${message}`);
      }
    } finally {
      entry.polling = false;
    }
  }

  // The fryer can come back on a different address after a router restart, and
  // the homebridge-miot config keeps the old one. Look for it by device id.
  async recoverAddress(entry) {
    const now = Date.now();
    if (entry.recovering || (entry.lastRecovery && now - entry.lastRecovery < 300000)) {
      return;
    }
    entry.recovering = true;
    entry.lastRecovery = now;
    try {
      const found = await discover();
      let match = null;
      if (entry.deviceId) {
        match = found.find((device) => device.deviceId === entry.deviceId) || null;
      } else if (found.length === 1) {
        match = found[0];
      }
      if (match && match.address !== entry.address) {
        this.log.warn(
          `[${entry.name}] found at ${match.address}, not ${entry.address}. Using it until the next restart; ` +
          'update the ip in the config and give the fryer a fixed address in the router.');
        entry.address = match.address;
        entry.device.client.address = match.address;
        entry.failures = 0;
      } else if (!match) {
        this.log.debug(`[${entry.name}] discovery found no matching device (${found.length} replied).`);
      }
    } catch (err) {
      this.log.debug(`[${entry.name}] discovery failed: ${err.message}`);
    } finally {
      entry.recovering = false;
    }
  }

  stop() {
    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers.clear();
    for (const entry of this.entries) {
      entry.device.close();
    }
    this.entries = [];
  }
}

module.exports = AirFryerThermostatPlatform;
module.exports.PLUGIN_NAME = PLUGIN_NAME;
module.exports.PLATFORM_NAME = PLATFORM_NAME;
