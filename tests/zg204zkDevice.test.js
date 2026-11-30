'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { ZCLNode } = require('zigbee-clusters');

class Device {

  updates = [];
  logs = [];

  log(...args) {
    this.logs.push(args.join(' '));
  }

  error(error) {
    assert.fail(error);
  }

  async setCapabilityValue(capability, value) {
    this.updates.push([capability, value]);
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

async function fixture() {
  const node = {
    endpointDescriptors: [{ endpointId: 1, inputClusters: [0, 1, 3, 0x0500, 0xef00] }],
    sendFrame: async () => {},
  };
  const device = new ZG204ZKDevice();
  await device.onNodeInit({ zclNode: new ZCLNode(node) });
  const receive = (cluster, hex) => node.handleFrame(1, cluster, Buffer.from(hex, 'hex'));
  return { device, receive };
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
});
