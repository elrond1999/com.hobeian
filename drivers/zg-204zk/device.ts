'use strict';

import { ZigBeeDevice } from 'homey-zigbeedriver';
import { ZCLNode } from 'zigbee-clusters';
import { TuyaDataTypes, TUYA_CLUSTER_ID } from '../../lib/TuyaCluster';
import { decodeTuyaDpValuesFromZclFrame } from '../../lib/tuyaFrame';

const SENSOR_ENDPOINT = 1;
const PRESENCE_DP = 1;
const BATTERY_DP = 121;
const SERVER_CLUSTER_FRAME = 0x09;
// Tuya data response, data report and alternate status/report commands.
const TUYA_REPORT_COMMANDS = new Set([0x01, 0x02, 0x05, 0x06, 0x0a]);

module.exports = class ZG204ZKDevice extends ZigBeeDevice {

  async onNodeInit({ zclNode }: { zclNode: ZCLNode }) {
    const endpoint = zclNode.endpoints[SENSOR_ENDPOINT];
    if (!endpoint) {
      this.error('ZG-204ZK: Zigbee endpoint 1 unavailable');
      return;
    }

    const handleFrame = endpoint.handleFrame.bind(endpoint);
    endpoint.handleFrame = (clusterId: number, frame: Buffer, meta: unknown) => {
      if (clusterId === TUYA_CLUSTER_ID && (frame[0] & SERVER_CLUSTER_FRAME) === SERVER_CLUSTER_FRAME) {
        this.processTuyaReport(frame);
      }
      return handleFrame(clusterId, frame, meta);
    };
    this.log('ZG-204ZK listening for presence and battery reports');
  }

  private processTuyaReport(frame: Buffer) {
    const { commandId, dpValues } = decodeTuyaDpValuesFromZclFrame(frame);
    if (!TUYA_REPORT_COMMANDS.has(commandId)) return;

    for (const { dp, datatype, data } of dpValues) {
      if (dp === PRESENCE_DP && datatype === TuyaDataTypes.BOOL && data.length === 1 && data[0] <= 1) {
        this.setCapabilityValue('alarm_motion', data[0] === 1).catch((error) => this.error(error));
      }
      if (dp === BATTERY_DP && datatype === TuyaDataTypes.VALUE && data.length === 4) {
        const battery = data.readUInt32BE(0);
        if (battery <= 100) {
          this.setCapabilityValue('measure_battery', battery).catch((error) => this.error(error));
        }
      }
    }
  }

};
