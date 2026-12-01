'use strict';

import { ZigBeeDevice } from 'homey-zigbeedriver';
import { CLUSTER, ZCLNode } from 'zigbee-clusters';
import { TuyaDataTypes, TUYA_CLUSTER_ID, TuyaSpecificCluster } from '../../lib/TuyaCluster';
import { decodeTuyaDpValuesFromZclFrame } from '../../lib/tuyaFrame';

const SENSOR_ENDPOINT = 1;
const PRESENCE_DP = 1;
const BATTERY_DP = 121;
const SERVER_CLUSTER_FRAME = 0x09;
const MANUFACTURER_SPECIFIC_FRAME = 0x04;
const IAS_ZONE_STATUS_CHANGE = 0x00;
const IAS_ZONE_STATUS_LENGTH = 6;
const SETTINGS_STORE_KEY = 'zg204zkPendingSettings';
const WAKE_DEBOUNCE_MS = 5000;
// Tuya data response, data report and alternate status/report commands.
const TUYA_REPORT_COMMANDS = new Set([0x01, 0x02, 0x05, 0x06, 0x0a]);

// ZG-204ZK uses different LED and anti-interference datapoints from ZG-204ZX.
type SettingDefinition = { dp: number; type: 'boolean' }
  | { dp: number; type: 'number'; min: number; max: number; scale: number };
const SETTINGS = {
  detection_distance: {
    dp: 4, type: 'number', min: 0, max: 5, scale: 100,
  },
  fading_time: {
    dp: 102, type: 'number', min: 10, max: 28800, scale: 1,
  },
  static_detection_sensitivity: {
    dp: 2, type: 'number', min: 0, max: 10, scale: 1,
  },
  motion_detection_sensitivity: {
    dp: 123, type: 'number', min: 0, max: 10, scale: 1,
  },
  indicator: { dp: 107, type: 'boolean' },
  anti_interference: { dp: 122, type: 'boolean' },
} as const satisfies Record<string, SettingDefinition>;
type SettingKey = keyof typeof SETTINGS;
type PendingSettings = Partial<Record<SettingKey, { value: number | boolean }>>;
const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

module.exports = class ZG204ZKDevice extends ZigBeeDevice {

  private lastDiagnostic = new Map<string, string>();
  private tuyaCluster?: TuyaSpecificCluster;
  private pendingSettings: PendingSettings = {};
  private settingsTask = Promise.resolve();
  private applyingSettings = false;
  private alwaysListening = false;
  private lastWakeAt = Number.NEGATIVE_INFINITY;

  async onNodeInit({ zclNode, node }: { zclNode: ZCLNode; node?: { receiveWhenIdle?: boolean } }) {
    this.pendingSettings = this.getStoreValue(SETTINGS_STORE_KEY) ?? {};
    this.alwaysListening = node?.receiveWhenIdle === true;
    const endpoint = zclNode.endpoints[SENSOR_ENDPOINT];
    if (!endpoint) {
      this.error('ZG-204ZK: Zigbee endpoint 1 unavailable');
      return;
    }

    this.tuyaCluster = endpoint.clusters[TuyaSpecificCluster.NAME];
    const handleFrame = endpoint.handleFrame.bind(endpoint);
    endpoint.handleFrame = (clusterId: number, frame: Buffer, meta: unknown) => {
      if (clusterId === TUYA_CLUSTER_ID) {
        this.processTuyaReport(frame);
      } else if (clusterId === CLUSTER.IAS_ZONE.ID) {
        this.observeIasReport(frame);
      }
      const handled = handleFrame(clusterId, frame, meta);
      if (clusterId === TUYA_CLUSTER_ID || clusterId === CLUSTER.IAS_ZONE.ID) {
        this.onDeviceAwake().catch((error) => this.error(error));
      }
      return handled;
    };
    this.log('ZG-204ZK listening on endpoint 1 with clusters:', Object.keys(endpoint.clusters).join(', '));
    if (this.alwaysListening) await this.applyPendingSettings().catch((error) => this.error(error));
  }

  async onSettings({ newSettings, changedKeys }: { newSettings: Record<string, unknown>; changedKeys: string[] }) {
    const changes: PendingSettings = {};
    for (const key of SETTING_KEYS) {
      if (!changedKeys.includes(key)) continue;
      const definition: SettingDefinition = SETTINGS[key];
      const value = newSettings[key];
      if (definition.type === 'boolean' && typeof value === 'boolean') {
        changes[key] = { value };
      } else if (definition.type === 'number' && typeof value === 'number'
        && value >= definition.min && value <= definition.max) {
        const rawValue = Math.round(value * definition.scale);
        if (rawValue / definition.scale !== value) throw new Error(`Invalid precision for ${key}`);
        changes[key] = { value: rawValue };
      } else {
        throw new Error(`Invalid value for ${key}`);
      }
    }
    if (Object.keys(changes).length === 0) return;

    await this.updatePendingSettings((pending) => ({ ...pending, ...changes }));
    this.log('ZG-204ZK settings queued', changes);
    if (this.alwaysListening) await this.applyPendingSettings().catch((error) => this.error(error));
  }

  async onEndDeviceAnnounce() {
    await this.onDeviceAwake();
  }

  private async onDeviceAwake() {
    if (this.applyingSettings || Object.keys(this.pendingSettings).length === 0) return;
    const now = Date.now();
    if (now - this.lastWakeAt < WAKE_DEBOUNCE_MS) return;
    this.lastWakeAt = now;
    await this.applyPendingSettings();
  }

  private enqueueSettingsTask(task: () => Promise<void>): Promise<void> {
    const next = this.settingsTask.then(task);
    this.settingsTask = next.catch(() => {});
    return next;
  }

  private updatePendingSettings(update: (pending: PendingSettings) => PendingSettings): Promise<void> {
    return this.enqueueSettingsTask(async () => {
      const next = update(this.pendingSettings);
      if (next === this.pendingSettings) return;
      await this.setStoreValue(SETTINGS_STORE_KEY, next);
      this.pendingSettings = next;
    });
  }

  private async applyPendingSettings() {
    const cluster = this.tuyaCluster;
    if (!cluster || this.applyingSettings) return;
    this.applyingSettings = true;
    try {
      do {
        const batch = Object.entries(this.pendingSettings) as [SettingKey, { value: number | boolean }][];
        for (const [key, entry] of batch) {
          if (this.pendingSettings[key] !== entry) continue;
          const { dp } = SETTINGS[key];
          try {
            if (typeof entry.value === 'boolean') {
              await cluster.setDatapointBool(dp, entry.value);
            } else {
              await cluster.setDatapointValue(dp, entry.value);
            }
          } catch (error) {
            this.error('ZG-204ZK setting write failed, retained for next wake', key, error);
            return;
          }
          this.log('ZG-204ZK setting sent', key, entry.value);
          await this.updatePendingSettings((pending) => {
            // Preserve edits made while the previous value was in flight.
            if (pending[key] !== entry) return pending;
            const next = { ...pending };
            delete next[key];
            return next;
          });
        }
      } while (this.alwaysListening && Object.keys(this.pendingSettings).length > 0);
    } finally {
      this.applyingSettings = false;
    }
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
      } else {
        this.processSettingReport(dp, datatype, data);
      }
    }
  }

  private processSettingReport(dp: number, datatype: number, data: Buffer) {
    const key = SETTING_KEYS.find((setting) => SETTINGS[setting].dp === dp);
    if (!key) return;

    const definition: SettingDefinition = SETTINGS[key];
    let value: boolean | number;
    if (definition.type === 'boolean' && datatype === TuyaDataTypes.BOOL && data.length === 1 && data[0] <= 1) {
      value = data[0] === 1;
    } else if (definition.type === 'number' && datatype === TuyaDataTypes.VALUE && data.length === 4) {
      value = data.readUInt32BE(0) / definition.scale;
      if (value < definition.min || value > definition.max) return;
    } else {
      return;
    }

    this.logDiagnostic(`setting ${key}`, `reported=${value}`);
    this.enqueueSettingsTask(async () => {
      if (!this.pendingSettings[key] && this.getSetting(key) !== value) {
        await this.setSettings({ [key]: value });
      }
    }).catch((error) => this.error(error));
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
