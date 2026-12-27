'use strict';

const PLATFORM_NAME = 'AirFryerThermostat';

module.exports = (api) => {
  api.registerPlatform(PLATFORM_NAME, require('./lib/fryerPlatform.js'));
};

module.exports.PLATFORM_NAME = PLATFORM_NAME;
