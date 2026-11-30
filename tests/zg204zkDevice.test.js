'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { ZCLNode } = require('zigbee-clusters');

test('ZG-204ZK reports presence and battery through Homey capabilities', async (t) => {
  const updates = [];
  class Device {

    log() {}

    error(error) {
      assert.fail(error);
    }

    async setCapabilityValue(capability, value) {
      updates.push([capability, value]);
    }

  }

  const load = Module._load;
  const stub = t.mock.method(Module, '_load', function loadDriver(request, ...args) {
    if (request === 'homey-zigbeedriver') return { ZigBeeDevice: Device };
    return load.call(this, request, ...args);
  });
  // eslint-disable-next-line global-require
  const ZG204ZKDevice = require('../.homeybuild/drivers/zg-204zk/device');
  stub.mock.restore();

  const node = {
    endpointDescriptors: [{ endpointId: 1, inputClusters: [0, 1, 3, 0xef00] }],
    sendFrame: async () => {},
  };
  const device = new ZG204ZKDevice();
  await device.onNodeInit({ zclNode: new ZCLNode(node) });

  const receive = (hex) => node.handleFrame(1, 0xef00, Buffer.from(hex, 'hex'));
  await receive('19010200010101000101790200040000004f'); // Presence on and 79% battery
  await receive('19021f00020101000100'); // Unrelated Tuya command
  await receive('19030200036e02000400000021'); // ZX battery datapoint
  await receive('1904020004790200020046'); // Invalid battery encoding
  await receive('19050600050101000100'); // Presence off via active-status report

  assert.deepEqual(updates, [
    ['alarm_motion', true],
    ['measure_battery', 79],
    ['alarm_motion', false],
  ]);
});
