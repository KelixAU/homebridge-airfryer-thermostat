'use strict';

// One air fryer: reads both baskets' target temperature and cooking state, and
// writes a single basket's target temperature. It never touches power, mode,
// time or the start action, so a write cannot start cooking.

const { MiioClient } = require('./miioClient.js');

const TOP_SIID = 6;
const BOTTOM_SIID = 7;
const MAIN_SIID = 2;

const PIID_TARGET_TEMPERATURE = 6;
const PIID_TARGET_TIME = 4;
const PIID_LEFT_TIME = 5;
const AIID_START_COOK = 1;
const AIID_CANCEL_COOKING = 2;
const PIID_BASKET_STATUS = 2;
const PIID_MAIN_STATUS = 26;

// Status values that mean the basket is doing something with heat.
const COOKING_STATUSES = new Set([2, 3, 4, 5, 6, 7, 9, 10]);

const SETTLE_MS = 600;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FryerDevice {
  constructor({ name, address, token, log, maxProperties = 4, port }) {
    this.name = name;
    this.address = address;
    this.client = new MiioClient({ address, token, log, maxProperties, port });
  }

  get connected() {
    return Boolean(this.client.did);
  }

  async read() {
    const wanted = [
      { siid: TOP_SIID, piid: PIID_TARGET_TEMPERATURE },
      { siid: BOTTOM_SIID, piid: PIID_TARGET_TEMPERATURE },
      { siid: MAIN_SIID, piid: PIID_MAIN_STATUS },
      { siid: TOP_SIID, piid: PIID_BASKET_STATUS },
      { siid: BOTTOM_SIID, piid: PIID_BASKET_STATUS },
      { siid: TOP_SIID, piid: PIID_TARGET_TIME },
      { siid: BOTTOM_SIID, piid: PIID_TARGET_TIME },
      { siid: TOP_SIID, piid: PIID_LEFT_TIME },
      { siid: BOTTOM_SIID, piid: PIID_LEFT_TIME },
    ];

    const values = new Map();
    const chunkSize = Math.max(1, this.client.maxProperties || 4);
    for (let i = 0; i < wanted.length; i += chunkSize) {
      const chunk = wanted.slice(i, i + chunkSize);
      const part = await this.client.readProperties(chunk);
      for (const [key, value] of part) {
        values.set(key, value);
      }
    }

    const pick = (siid, piid) => {
      const entry = values.get(`${siid}:${piid}`);
      if (!entry || entry.code !== 0) {
        return null;
      }
      return entry.value;
    };

    return {
      main: pick(MAIN_SIID, PIID_MAIN_STATUS),
      top: {
        target: pick(TOP_SIID, PIID_TARGET_TEMPERATURE),
        time: pick(TOP_SIID, PIID_TARGET_TIME),
        left: pick(TOP_SIID, PIID_LEFT_TIME),
        status: pick(TOP_SIID, PIID_BASKET_STATUS),
      },
      bottom: {
        target: pick(BOTTOM_SIID, PIID_TARGET_TEMPERATURE),
        time: pick(BOTTOM_SIID, PIID_TARGET_TIME),
        left: pick(BOTTOM_SIID, PIID_LEFT_TIME),
        status: pick(BOTTOM_SIID, PIID_BASKET_STATUS),
      },
    };
  }

  async startCooking(siid) {
    await this.client.action({ siid, aiid: AIID_START_COOK });
    await sleep(SETTLE_MS);
    return this.read();
  }

  async cancelCooking(siid) {
    await this.client.action({ siid, aiid: AIID_CANCEL_COOKING });
    await sleep(SETTLE_MS);
    return this.read();
  }

  async setTargetTime(siid, minutes) {
    await this.client.writeProperty({ siid, piid: PIID_TARGET_TIME, value: minutes });
    await sleep(SETTLE_MS);
    return this.read();
  }

  async setTargetTemperature(siid, value) {
    await this.client.writeProperty({ siid, piid: PIID_TARGET_TEMPERATURE, value });
    // Read the device back rather than trusting the write: the fryer may
    // round, clamp, or ignore the value while it is idle.
    await sleep(SETTLE_MS);
    return this.read();
  }

  isCooking(status) {
    return COOKING_STATUSES.has(status);
  }

  close() {
    this.client.close();
  }
}

module.exports = {
  FryerDevice,
  TOP_SIID,
  BOTTOM_SIID,
  PIID_TARGET_TIME,
  COOKING_STATUSES,
};
