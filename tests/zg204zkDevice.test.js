'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { setImmediate: settle } = require('node:timers/promises');
const { ZCLNode } = require('zigbee-clusters');

class Device {

  updates = [];
  logs = [];
  errors = [];
  settings = {};

  log(...args) {
    this.logs.push(args.join(' '));
  }

  error(...args) {
    this.errors.push(args);
  }

  async setCapabilityValue(capability, value) {
    this.updates.push([capability, value]);
  }

  getStoreValue(key) {
    return structuredClone(this.store.get(key));
  }

  async setStoreValue(key, value) {
    this.store.set(key, structuredClone(value));
  }

  getSetting(key) {
    return this.settings[key];
  }

  async setSettings(settings) {
    Object.assign(this.settings, settings);
  }

}

const load = Module._load;
let ZG204ZKDevice;
try {
  Module._load = function loadDriver(request, ...args) {
    if (request === 'homey-zigbeedriver') return { ZigBeeDevice: Device };
    return load.call(this, request, ...args);
  };
  // eslint-disable-next-line global-require
  ZG204ZKDevice = require('../.homeybuild/drivers/zg-204zk/device');
} finally {
  Module._load = load;
}

async function fixture({ store = new Map(), receiveWhenIdle = false, transmit = async () => {} } = {}) {
  const frames = [];
  const node = {
    endpointDescriptors: [{ endpointId: 1, inputClusters: [0, 1, 3, 0x0500, 0xef00] }],
    receiveWhenIdle,
    async sendFrame(endpoint, cluster, frame) {
      if ((frame[0] & 0x03) === 0 && frame[2] === 0x0b) return; // ZCL library's default response
      frames.push({ endpoint, cluster, frame });
      await transmit();
    },
  };
  const device = new ZG204ZKDevice();
  device.store = store;
  await device.onNodeInit({ zclNode: new ZCLNode(node), node });
  const receive = (cluster, hex) => node.handleFrame(1, cluster, Buffer.from(hex, 'hex'));
  return { device, receive, frames };
}

test('ZG-204ZK reports Boolean, enum and numeric presence and preserves battery reporting', async () => {
  const { device, receive } = await fixture();

  await receive(0xef00, '19010200010101000101790200040000004f'); // Boolean on and 79% battery
  await receive(0xef00, '19021f00020101000100'); // Unrelated Tuya command
  await receive(0xef00, '19030200036e02000400000021'); // ZX battery datapoint
  await receive(0xef00, '1904020004790200020046'); // Invalid battery encoding
  await receive(0xef00, '19050600050101000100'); // Boolean off via active-status report
  await receive(0xef00, '19060200060104000101'); // Enum on
  await receive(0xef00, '19070200070104000102'); // Unknown enum value
  await receive(0xef00, '19080200080102000101'); // Invalid numeric presence length
  await receive(0xef00, '19090200090102000400000000'); // Numeric off

  assert.deepEqual(device.updates, [
    ['alarm_motion', true],
    ['measure_battery', 79],
    ['alarm_motion', false],
    ['alarm_motion', true],
    ['alarm_motion', false],
  ]);
  assert.deepEqual(device.errors, []);
});

test('ZG-204ZK diagnostics distinguish IAS changes from rejected Tuya presence', async () => {
  const { device, receive } = await fixture();

  await receive(0x0500, '190100010000000000');
  await receive(0x0500, '190200010000000000'); // Same IAS status with a different sequence
  await receive(0x0500, '190300000000000000');
  await receive(0xef00, '19040200040104000102');

  const log = device.logs.join('\n');
  assert.match(log, /IAS[^\n]*command=0x0[^\n]*zoneStatus=0x1/);
  assert.match(log, /IAS[^\n]*command=0x0[^\n]*zoneStatus=0x0/);
  assert.equal(device.logs.filter((line) => line.includes('zoneStatus=0x1')).length, 1);
  assert.match(log, /Tuya[^\n]*command=0x2[^\n]*dp=1[^\n]*type=4[^\n]*length=1/);
  assert.match(log, /Tuya presence[^\n]*type=4[^\n]*value=2[^\n]*ignored/);
  assert.deepEqual(device.updates, []);
  assert.deepEqual(device.errors, []);
});

test('ZG-204ZK writes all six settings with their own Tuya wire values on the next report', async () => {
  const { device, receive, frames } = await fixture();
  const newSettings = {
    detection_distance: 4.29,
    fading_time: 90,
    static_detection_sensitivity: 7,
    motion_detection_sensitivity: 8,
    indicator: false,
    anti_interference: true,
  };
  await device.onSettings({ newSettings, changedKeys: Object.keys(newSettings) });
  assert.deepEqual(frames, []);
  await receive(0xef00, '19010200010104000101'); // The sensor is awake and reports presence
  await settle();

  assert.ok(frames.every(({ endpoint, cluster, frame }) => endpoint === 1 && cluster === 0xef00 && frame[2] === 0));
  assert.deepEqual(frames.map(({ frame }) => frame.subarray(5).toString('hex')), [
    '04020004000001ad', // 429 cm
    '660200040000005a', // 90 seconds
    '0202000400000007',
    '7b02000400000008',
    '6b01000100',
    '7a01000101',
  ]);
  assert.deepEqual(device.updates, [['alarm_motion', true]]);
});

test('ZG-204ZK retries only the unsent settings after a failed wake and app restart', async () => {
  const store = new Map();
  let attempts = 0;
  const first = await fixture({
    store,
    transmit: async () => {
      attempts += 1;
      if (attempts === 2) throw new Error('The sensor went to sleep');
    },
  });
  const newSettings = { detection_distance: 5, fading_time: 45, static_detection_sensitivity: 5 };
  await first.device.onSettings({ newSettings, changedKeys: ['detection_distance', 'fading_time'] });
  await first.device.onEndDeviceAnnounce();
  assert.deepEqual(first.frames.map(({ frame }) => frame[5]), [4, 102]);
  assert.equal(first.device.errors.length, 1);

  const restarted = await fixture({ store });
  assert.deepEqual(restarted.frames, []);
  await restarted.device.onEndDeviceAnnounce();
  assert.deepEqual(restarted.frames.map(({ frame }) => frame.subarray(5).toString('hex')), ['660200040000002d']);
  const nextRestart = await fixture({ store });
  await nextRestart.device.onEndDeviceAnnounce();
  assert.deepEqual(nextRestart.frames, []);
});

test('ZG-204ZK validates edits before transmitting and immediately applies them to an awake device', async () => {
  const { device, frames } = await fixture({ receiveWhenIdle: true });
  const newSettings = { fading_time: 9, indicator: false };
  await assert.rejects(device.onSettings({ newSettings, changedKeys: Object.keys(newSettings) }), /fading_time/);
  await assert.rejects(device.onSettings({
    newSettings: { detection_distance: 4.291 }, changedKeys: ['detection_distance'],
  }), /detection_distance/);
  assert.deepEqual(frames, []);

  await device.onSettings({ newSettings, changedKeys: ['indicator'] });
  assert.deepEqual(frames.map(({ frame }) => frame.subarray(5).toString('hex')), ['6b01000100']);
});

test('ZG-204ZK adopts reported values and preserves newer edits made during a write', async () => {
  const store = new Map();
  let signalStarted;
  const started = new Promise((resolve) => {
    signalStarted = resolve;
  });
  let finishWrite;
  const firstWrite = new Promise((resolve) => {
    finishWrite = resolve;
  });
  const first = await fixture({
    store,
    transmit: () => {
      signalStarted();
      return firstWrite;
    },
  });
  await first.receive(0xef00, '1901020001040200040000014a6b01000100'); // 3.30 m, LED off
  await settle();
  assert.deepEqual(first.device.settings, { detection_distance: 3.3, indicator: false });
  assert.deepEqual(first.frames, []);
  await first.device.onSettings({ newSettings: { detection_distance: 4 }, changedKeys: ['detection_distance'] });
  const sending = first.device.onEndDeviceAnnounce();
  await started;
  await first.device.onSettings({ newSettings: { detection_distance: 5 }, changedKeys: ['detection_distance'] });
  finishWrite();
  await sending;

  const restarted = await fixture({ store });
  restarted.device.settings.detection_distance = 5; // Homey has already saved the user's requested value
  await restarted.receive(0xef00, '19020200020402000400000190'); // Device still reports the older 4 m value
  await settle();
  assert.equal(restarted.device.settings.detection_distance, 5);
  assert.deepEqual(restarted.frames.map(({ frame }) => frame.subarray(5).toString('hex')), ['04020004000001f4']);
});
