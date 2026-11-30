'use strict';

import { ZigBeeDevice } from 'homey-zigbeedriver';
import { CLUSTER, ZCLNode } from 'zigbee-clusters';
import { TuyaDataTypes, TUYA_CLUSTER_ID } from '../../lib/TuyaCluster';
import { decodeTuyaDpValuesFromZclFrame } from '../../lib/tuyaFrame';

const SENSOR_ENDPOINT = 1;
const PRESENCE_DP = 1;
const BATTERY_DP = 121;
const SERVER_CLUSTER_FRAME = 0x09;
const MANUFACTURER_SPECIFIC_FRAME = 0x04;
const IAS_ZONE_STATUS_CHANGE = 0x00;
const IAS_ZONE_STATUS_LENGTH = 6;
// Tuya data response, data report and alternate status/report commands.
const TUYA_REPORT_COMMANDS = new Set([0x01, 0x02, 0x05, 0x06, 0x0a]);

module.exports = class ZG204ZKDevice extends ZigBeeDevice {

  private lastDiagnostic = new Map<string, string>();

  async onNodeInit({ zclNode }: { zclNode: ZCLNode }) {
    const endpoint = zclNode.endpoints[SENSOR_ENDPOINT];
    if (!endpoint) {
      this.error('ZG-204ZK: Zigbee endpoint 1 unavailable');
      return;
    }

    const handleFrame = endpoint.handleFrame.bind(endpoint);
    endpoint.handleFrame = (clusterId: number, frame: Buffer, meta: unknown) => {
      if (clusterId === TUYA_CLUSTER_ID) {
        this.processTuyaReport(frame);
      } else if (clusterId === CLUSTER.IAS_ZONE.ID) {
        this.observeIasReport(frame);
      }
      return handleFrame(clusterId, frame, meta);
    };
    this.log('ZG-204ZK listening on endpoint 1 with clusters:', Object.keys(endpoint.clusters).join(', '));
  }

  private processTuyaReport(frame: Buffer) {
    const { zclHeaderLength, commandId, dpValues } = decodeTuyaDpValuesFromZclFrame(frame);
    if (zclHeaderLength === 0) return;

    const datapoints = dpValues.map(({ dp, datatype, data }) => `dp=${dp}/type=${datatype}/length=${data.length}`);
    this.logDiagnostic('Tuya frame', `command=0x${commandId.toString(16)} control=0x${frame[0].toString(16)} ${datapoints.join(', ')}`);
    if ((frame[0] & SERVER_CLUSTER_FRAME) !== SERVER_CLUSTER_FRAME || !TUYA_REPORT_COMMANDS.has(commandId)) return;

    for (const { dp, datatype, data } of dpValues) {
      if (dp === PRESENCE_DP) {
        this.processPresence(datatype, data);
      } else if (dp === BATTERY_DP && datatype === TuyaDataTypes.VALUE && data.length === 4) {
        const battery = data.readUInt32BE(0);
        if (battery <= 100) {
          this.setCapabilityValue('measure_battery', battery).catch((error) => this.error(error));
        }
      }
    }
  }

  private processPresence(datatype: number, data: Buffer) {
    let value: number | undefined;
    const isByteType = datatype === TuyaDataTypes.BOOL || datatype === TuyaDataTypes.ENUM;
    if (isByteType && data.length === 1) {
      value = data[0];
    } else if (datatype === TuyaDataTypes.VALUE && data.length === 4) {
      value = data.readUInt32BE(0);
    }
    const accepted = value === 0 || value === 1;
    this.logDiagnostic('Tuya presence', `type=${datatype} length=${data.length} value=${value ?? 'unknown'} ${accepted ? 'accepted' : 'ignored'}`);
    if (accepted) {
      this.setCapabilityValue('alarm_motion', value === 1).catch((error) => this.error(error));
    }
  }

  private observeIasReport(frame: Buffer) {
    const headerLength = (frame[0] & MANUFACTURER_SPECIFIC_FRAME) !== 0 ? 5 : 3;
    if (frame.length < headerLength) return;

    const commandId = frame[headerLength - 1];
    let details = `command=0x${commandId.toString(16)} control=0x${frame[0].toString(16)}`;
    if ((frame[0] & SERVER_CLUSTER_FRAME) === SERVER_CLUSTER_FRAME
      && commandId === IAS_ZONE_STATUS_CHANGE && frame.length === headerLength + IAS_ZONE_STATUS_LENGTH) {
      details += ` zoneStatus=0x${frame.readUInt16LE(headerLength).toString(16)}`;
    }
    this.logDiagnostic('IAS Zone frame', details);
  }

  private logDiagnostic(report: string, details: string) {
    if (this.lastDiagnostic.get(report) === details) return;
    this.lastDiagnostic.set(report, details);
    this.log(`ZG-204ZK ${report}`, details);
  }

};
