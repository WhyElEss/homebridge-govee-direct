import type { PlatformConfig } from 'homebridge';

export interface DeviceConfig {
  name: string;
  deviceId: string;
  /** Default true. Set false to keep a known device out of HomeKit without removing its entry. */
  enabled?: boolean;
  minMireds?: number;
  maxMireds?: number;
  adaptiveLighting?: boolean;
  enableEffects?: boolean;
  /**
   * Which of this device's effects appear as Inputs on its Effects
   * accessory. Managed by the plugin's own settings UI (see homebridge-ui),
   * which lists every effect gv2mqtt has discovered for this specific lamp.
   *
   * Absent and empty mean different things, deliberately: absent is the
   * default, "all of them" (capped at the HomeKit limit, and effects Govee
   * adds later appear on their own), while an empty array means the user
   * chose none and the accessory carries only "Normal Light". Without that
   * distinction there is no way to express "none", and the settings page
   * cannot offer a Deselect-all that survives being saved.
   */
  visibleEffects?: string[];
  colorSaturationThreshold?: number;
  turnOffOnStartup?: boolean;
  turnOffOnStartupDelayMs?: number;
  /**
   * Exposes a "<name> Alert" switch: turning it on captures a snapshot of
   * whatever the light is currently doing (including an active effect) and
   * forces it to alertHue/alertSaturation/alertBrightness; turning it off
   * restores the snapshot exactly. Meant for automations like "flash red
   * while the front door is open, then go back to whatever it was doing" -
   * see README.
   */
  enableAlert?: boolean;
  alertHue?: number;
  alertSaturation?: number;
  alertBrightness?: number;
}

export interface GoveePlatformConfig extends PlatformConfig {
  /** Govee Developer API key (README, Configuration). */
  apiKey?: string;
  /**
   * For this long after a command, a report on that property is believed only if it agrees
   * with the command (ADR-2 of homebridge-govee-gv2mqtt, carried over). Default 10000.
   */
  optimisticCacheMs?: number;
  /** How often each device's state is read from Govee. Default 900000 (15 min), as govee2mqtt did. */
  pollIntervalMs?: number;
  /** Expose every light and humidifier on the account, not only the ones listed in `devices`. Default false. */
  autoDiscover?: boolean;
  devices?: DeviceConfig[];
}

/** GoveePlatformConfig with every optional field resolved to its default. */
export interface ResolvedPlatformConfig {
  apiKey: string;
  optimisticCacheMs: number;
  pollIntervalMs: number;
  autoDiscover: boolean;
  devices: DeviceConfig[];
}

export const DEFAULT_POLL_INTERVAL_MS = 900_000;

/**
 * A device id without separators, upper case: "AA:BB:CC:DD:EE:FF:00:03" -> "AABBCCDDEEFF0003".
 * Govee's API uses the colon form; config entries may use either, so that a `devices` list
 * from homebridge-govee-gv2mqtt (which used the compact form) can be reused as it is.
 */
export function compactDeviceId(id: string): string {
  return String(id ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
}

export function resolvePlatformConfig(config: GoveePlatformConfig): ResolvedPlatformConfig {
  return {
    apiKey: typeof config.apiKey === 'string' ? config.apiKey.trim() : '',
    optimisticCacheMs: config.optimisticCacheMs ?? 10000,
    pollIntervalMs: config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    autoDiscover: config.autoDiscover ?? false,
    devices: (config.devices ?? []).map((d) => ({ ...d, deviceId: compactDeviceId(d.deviceId) })),
  };
}


/**
 * Channel names on the in-process bus (src/bus.ts). They are the topic names the HomeKit
 * layer used with govee2mqtt, kept so that layer and its tests carried over unchanged.
 */
export const LIGHT_CHANNEL_PREFIX = 'gv2mqtt/light';

export interface ResolvedDeviceConfig {
  name: string;
  deviceId: string;
  enabled: boolean;
  minMireds: number;
  maxMireds: number;
  adaptiveLighting: boolean;
  enableEffects: boolean;
  /** null when unset - see DeviceConfig.visibleEffects for why that differs from []. */
  visibleEffects: string[] | null;
  colorSaturationThreshold: number;
  turnOffOnStartup: boolean;
  turnOffOnStartupDelayMs: number;
  enableAlert: boolean;
  alertHue: number;
  alertSaturation: number;
  alertBrightness: number;
  stateTopic: string;
  commandTopic: string;
  /** gv2mqtt's "Request Platform API State" button: poll Govee now and publish the state. */
  requestStateTopic: string;
  discoveryConfigTopic: string;
}

export function resolveDeviceConfig(device: DeviceConfig): ResolvedDeviceConfig {
  const topicPrefix = LIGHT_CHANNEL_PREFIX;
  return {
    name: device.name,
    deviceId: device.deviceId,
    enabled: device.enabled ?? true,
    minMireds: device.minMireds ?? 111,
    maxMireds: device.maxMireds ?? 500,
    adaptiveLighting: device.adaptiveLighting ?? true,
    enableEffects: device.enableEffects ?? true,
    visibleEffects: Array.isArray(device.visibleEffects) ? device.visibleEffects : null,
    colorSaturationThreshold: device.colorSaturationThreshold ?? 0.75,
    turnOffOnStartup: device.turnOffOnStartup ?? false,
    turnOffOnStartupDelayMs: device.turnOffOnStartupDelayMs ?? 10000,
    enableAlert: device.enableAlert ?? false,
    alertHue: device.alertHue ?? 0,
    alertSaturation: device.alertSaturation ?? 100,
    alertBrightness: device.alertBrightness ?? 100,
    stateTopic: `${topicPrefix}/${device.deviceId}/state`,
    commandTopic: `${topicPrefix}/${device.deviceId}/command`,
    // Outside the light prefix: gv2mqtt routes it as "gv2mqtt/:id/request-platform-data".
    requestStateTopic: `gv2mqtt/${device.deviceId}/request-platform-data`,
    // gv2mqtt's Home Assistant MQTT discovery config topic for this device's
    // light entity; its "effect_list" field is the real per-device scene/
    // music/DIY effect list fetched from Govee's own API. See GoveeDevice.
    // Topic is literally "{disco_prefix}/{integration}/{unique_id}/config"
    // (gv2mqtt's own publish_entity_config), and the light's unique_id is
    // "gv2mqtt-{deviceId}" - three segments before "config", not four.
    discoveryConfigTopic: `homeassistant/light/gv2mqtt-${device.deviceId}/config`,
  };
}
