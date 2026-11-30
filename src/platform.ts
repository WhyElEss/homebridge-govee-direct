import fs from 'node:fs';
import path from 'node:path';

import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';

import { AlertAccessory } from './alert-accessory.js';
import { LocalBus } from './bus.js';
import {
  compactDeviceId,
  type DeviceConfig,
  type GoveePlatformConfig,
  resolveDeviceConfig,
  type ResolvedDeviceConfig,
  resolvePlatformConfig,
  type ResolvedPlatformConfig,
} from './config.js';
import { DirectBridge, type HumidifierLink, type LightLink } from './direct-bridge.js';
import { EffectsAccessory } from './effects-accessory.js';
import { GoveeClient, type GoveeClientOptions } from './govee/client.js';
import type { GoveeDevice as ApiDevice } from './govee/types.js';
import { GoveeDevice } from './govee-device.js';
import { GoveeHumidifier } from './humidifier.js';
import { LightAccessory } from './light-accessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

type EntityKind = 'light' | 'humidifier';

/** Govee device types (the `type` field of GET /user/devices) this plugin exposes. */
const KIND_BY_TYPE: Record<string, EntityKind> = {
  'devices.types.light': 'light',
  'devices.types.humidifier': 'humidifier',
};

/** How often the account's device list is read: devices added to or removed from the account. */
export const DEVICE_LIST_INTERVAL_MS = 600_000;
/** A device missing from this many device lists in a row leaves HomeKit; never on a failed read. */
export const MISSING_CHECKS_BEFORE_REMOVAL = 2;
/**
 * How often a device's effect list is read again when its entry in the device list has not
 * changed. Effects Govee adds later still appear on their own, without two scene requests
 * per lamp in every 10-minute device list (docs/ADR.md, ADR-13).
 */
export const EFFECTS_REFRESH_MS = 24 * 60 * 60 * 1000;
/** Spacing between the first state reads of consecutive devices at startup. */
const POLL_STAGGER_MS = 2_000;
const REMOVED_FILE = 'homebridge-govee-direct.removed.json';

/** Seams for tests: the API client the platform creates. */
export const platformDeps = {
  createClient: (options: GoveeClientOptions): GoveeClient => new GoveeClient(options),
};

/**
 * What the plugin keeps in each accessory's context: which device and kind it belongs to,
 * and the device's entry from Govee's list, so the device works from the cache when the
 * list cannot be read at startup.
 */
interface DeviceContext {
  deviceId?: string;
  kind?: EntityKind;
  goveeDevice?: ApiDevice;
}

interface DeviceRuntime {
  resolved: ResolvedDeviceConfig;
  api: ApiDevice;
  kind: EntityKind;
  light?: GoveeDevice;
  lightLink?: LightLink;
  humidifier?: GoveeHumidifier;
  humidifierLink?: HumidifierLink;
  exposed: boolean;
  /** When the effect list was last read (ms since epoch). */
  effectsReadAt?: number;
}

/**
 * Homebridge dynamic platform for Govee devices on the official Developer Platform API.
 * Structure per homebridge-plugin-template (src/platform.ts): cached accessories are collected
 * in configureAccessory(), and devices are set up only after `didFinishLaunching`.
 */
export class GoveeDirectPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  /** Accessories restored from the Homebridge cache, plus any registered this run, by UUID. */
  private readonly accessories = new Map<string, PlatformAccessory>();
  /** UUIDs set up this run; after the first successful device list, everything else is stale. */
  private readonly builtUuids = new Set<string>();
  private readonly runtimes = new Map<string, DeviceRuntime>();
  private readonly missingChecks = new Map<string, number>();
  /** Devices taken out of HomeKit because they left the Govee account; kept on disk (REMOVED_FILE). */
  private readonly removedFromAccount = new Set<string>();
  private readonly settings: ResolvedPlatformConfig;
  private client?: GoveeClient;
  private bridge?: DirectBridge;
  private bus?: LocalBus;
  private listTimer?: NodeJS.Timeout;
  private prunedOnce = false;

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.settings = resolvePlatformConfig(config as GoveePlatformConfig);

    this.api.on('didFinishLaunching', () => {
      try {
        this.start();
      } catch (err) {
        // Verified Plugins requirement: the plugin catches and logs its own errors.
        this.log.error('Failed to start:', err instanceof Error ? err.message : String(err));
      }
    });
    this.api.on('shutdown', () => {
      clearInterval(this.listTimer);
      this.bridge?.stop();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
  }

  private start(): void {
    if (!this.settings.apiKey) {
      // Verified Plugins requirement: the plugin must not start unless it is configured.
      this.log.warn('No Govee API key configured; the plugin is not starting.');
      return;
    }
    this.client = platformDeps.createClient({ apiKey: this.settings.apiKey });
    this.bus = new LocalBus();
    // Every device listens on the one bus; Node would warn from the eleventh on.
    this.bus.setMaxListeners(0);
    this.bridge = new DirectBridge(this.client, this.bus, this.log, { pollIntervalMs: this.settings.pollIntervalMs });
    this.loadRemovedFromAccount();

    // Devices known from the cache work straight away, before Govee's list arrives.
    for (const accessory of this.accessories.values()) {
      const ctx = accessory.context as DeviceContext;
      if (ctx.goveeDevice && ctx.deviceId && this.configuredDevice(ctx.deviceId) && !this.runtimes.has(ctx.deviceId)) {
        this.setUp(ctx.goveeDevice);
      }
    }

    void this.readDeviceList();
    this.listTimer = setInterval(() => void this.readDeviceList(), DEVICE_LIST_INTERVAL_MS);
  }

  private configuredDevice(deviceId: string): DeviceConfig | undefined {
    return this.settings.devices.find((d) => d.deviceId === deviceId);
  }

  private uuidFor(key: string): string {
    return this.api.hap.uuid.generate(`${PLUGIN_NAME}:${key}`);
  }

  private async readDeviceList(): Promise<void> {
    let devices: ApiDevice[];
    try {
      devices = await this.client!.getDevices();
    } catch (err) {
      this.log.warn(`Could not read the Govee device list: ${err instanceof Error ? err.message : String(err)}. `
        + 'Devices stay as they are; the next attempt is in 10 minutes.');
      return;
    }
    try {
      this.applyDeviceList(devices);
    } catch (err) {
      this.log.error('Failed to apply the Govee device list:', err instanceof Error ? err.message : String(err));
    }
  }

  private applyDeviceList(devices: ApiDevice[]): void {
    const seen = new Set<string>();
    for (const device of devices) {
      const id = compactDeviceId(device.device);
      seen.add(id);
      const kind = KIND_BY_TYPE[device.type ?? ''];
      const configured = this.configuredDevice(id);
      if (!configured && !this.settings.autoDiscover) {
        continue;
      }
      if (!kind) {
        if (configured) {
          this.log.warn(`"${configured.name}" (${id}) is a ${device.type ?? 'device of unknown type'}; `
            + 'this plugin exposes lights and humidifiers only.');
        }
        continue;
      }
      if (this.removedFromAccount.delete(id)) {
        this.saveRemovedFromAccount();
        this.log.info(`${id} is back in the Govee account.`);
      }
      if (!configured) {
        this.persistDiscoveredDevice(id, device.deviceName || id);
      }
      this.setUp(device);
    }

    for (const runtime of this.runtimes.values()) {
      const id = runtime.resolved.deviceId;
      if (seen.has(id) || !runtime.exposed) {
        this.missingChecks.delete(id);
        continue;
      }
      const missing = (this.missingChecks.get(id) ?? 0) + 1;
      this.missingChecks.set(id, missing);
      if (missing >= MISSING_CHECKS_BEFORE_REMOVAL) {
        this.log.info(`"${runtime.resolved.name}" (${id}) is no longer in the Govee account; removing it from HomeKit.`);
        this.unregister([`${id}-light`, `${id}-effects`, `${id}-alert`, `${id}-humidifier`].map((k) => this.uuidFor(k)));
        runtime.exposed = false;
        this.missingChecks.delete(id);
        this.removedFromAccount.add(id);
        this.saveRemovedFromAccount();
      }
    }

    if (!this.prunedOnce) {
      this.prunedOnce = true;
      this.pruneUnbuilt();
    }
  }

  /** Creates (once) or refreshes a device's runtime and exposes it unless it is disabled or removed. */
  private setUp(device: ApiDevice): void {
    const id = compactDeviceId(device.device);
    const kind = KIND_BY_TYPE[device.type ?? ''];
    const configured = this.configuredDevice(id) ?? { name: device.deviceName || id, deviceId: id };
    const resolved = resolveDeviceConfig(configured, device);
    if (!kind || !resolved.enabled) {
      if (!resolved.enabled && !this.runtimes.has(id)) {
        this.log.info(`"${resolved.name}" (${id}) is disabled; not exposing it.`);
      }
      return;
    }
    if (this.removedFromAccount.has(id)) {
      return;
    }

    let runtime = this.runtimes.get(id);
    if (runtime) {
      const changed = JSON.stringify(runtime.api) !== JSON.stringify(device);
      runtime.api = device;
      runtime.lightLink?.updateDevice(device);
      runtime.humidifierLink?.updateDevice(device);
      if (runtime.exposed) {
        if (changed || Date.now() - (runtime.effectsReadAt ?? 0) >= EFFECTS_REFRESH_MS) {
          this.refreshEffects(runtime);
        }
        this.storeContext(runtime);
        return;
      }
    } else {
      runtime = { resolved, api: device, kind, exposed: false };
      this.runtimes.set(id, runtime);
    }

    if (kind === 'light') {
      this.exposeLight(runtime);
    } else {
      this.exposeHumidifier(runtime);
    }
    runtime.exposed = true;
    this.storeContext(runtime);
  }

  private exposeLight(runtime: DeviceRuntime): void {
    const { resolved } = runtime;
    const id = resolved.deviceId;
    if (!runtime.light) {
      runtime.light = new GoveeDevice(this.bus!, resolved, this.settings.optimisticCacheMs, this.log);
      runtime.lightLink = this.bridge!.addLight(runtime.api, id, resolved.name, {
        state: resolved.stateTopic,
        command: resolved.commandTopic,
        requestState: resolved.requestStateTopic,
        discovery: resolved.discoveryConfigTopic,
        availability: resolved.availabilityTopic,
      });
      runtime.lightLink.start(this.runtimes.size * POLL_STAGGER_MS);
    }
    const device = runtime.light;
    this.addOrRestoreAccessory(`${id}-light`, resolved.name, this.api.hap.Categories.LIGHTBULB,
      (accessory) => new LightAccessory(this, accessory, device));
    if (resolved.enableEffects) {
      this.addOrRestoreAccessory(`${id}-effects`, `${resolved.name} Effects`, this.api.hap.Categories.TELEVISION,
        (accessory) => new EffectsAccessory(this, accessory, device));
    }
    if (resolved.enableAlert) {
      this.addOrRestoreAccessory(`${id}-alert`, `${resolved.name} Alert`, this.api.hap.Categories.SWITCH,
        (accessory) => new AlertAccessory(this, accessory, device));
    }
    this.refreshEffects(runtime);
  }

  private refreshEffects(runtime: DeviceRuntime): void {
    if (runtime.lightLink) {
      runtime.effectsReadAt = Date.now();
      runtime.lightLink.refreshEffects();
    }
  }

  private exposeHumidifier(runtime: DeviceRuntime): void {
    const { resolved } = runtime;
    const id = resolved.deviceId;
    if (!runtime.humidifier) {
      runtime.humidifier = new GoveeHumidifier(this, this.bus!, resolved, this.settings.optimisticCacheMs, this.log);
      runtime.humidifierLink = this.bridge!.addHumidifier(runtime.api, id, resolved.name);
      runtime.humidifierLink.start(this.runtimes.size * POLL_STAGGER_MS);
    }
    const humidifier = runtime.humidifier;
    this.addOrRestoreAccessory(`${id}-humidifier`, resolved.name, this.api.hap.Categories.AIR_HUMIDIFIER,
      (accessory) => humidifier.attach(accessory));
  }

  /** The main accessory of each device carries its context; written only when it changed. */
  private storeContext(runtime: DeviceRuntime): void {
    const id = runtime.resolved.deviceId;
    const accessory = this.accessories.get(this.uuidFor(`${id}-${runtime.kind}`));
    if (!accessory) {
      return;
    }
    const merged = { ...accessory.context, deviceId: id, kind: runtime.kind, goveeDevice: runtime.api };
    if (JSON.stringify(accessory.context) !== JSON.stringify(merged)) {
      accessory.context = merged;
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  private addOrRestoreAccessory(key: string, displayName: string, category: number,
    build: (accessory: PlatformAccessory) => unknown): PlatformAccessory {
    const uuid = this.uuidFor(key);
    let accessory = this.accessories.get(uuid);
    if (accessory) {
      if (!this.builtUuids.has(uuid)) {
        this.log.info(`Restoring cached accessory: ${displayName}`);
      }
    } else {
      this.log.info(`Registering new accessory: ${displayName}`);
      accessory = new this.api.platformAccessory(displayName, uuid, category);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.set(uuid, accessory);
    }
    if (!this.builtUuids.has(uuid)) {
      this.builtUuids.add(uuid);
      build(accessory);
    }
    return accessory;
  }

  /** Cached accessories nothing claimed after the first successful device list. */
  private pruneUnbuilt(): void {
    const stale = [...this.accessories.keys()].filter((uuid) => !this.builtUuids.has(uuid));
    if (stale.length > 0) {
      this.log.info(`Removing ${stale.length} cached accessory(ies) no longer in the config or the Govee account.`);
      this.unregister(stale);
    }
  }

  private unregister(uuids: string[]): void {
    const gone = uuids.map((uuid) => this.accessories.get(uuid)).filter((a): a is PlatformAccessory => !!a);
    for (const uuid of uuids) {
      this.accessories.delete(uuid);
      this.builtUuids.delete(uuid);
    }
    if (gone.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, gone);
    }
  }

  /**
   * Appends an auto-discovered device to this platform's `devices` in config.json, so it shows
   * on the settings page as if added by hand (behaviour carried over from homebridge-govee-gv2mqtt).
   */
  private persistDiscoveredDevice(deviceId: string, name: string): void {
    const configPath = this.api.user.configPath();
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const platforms: Record<string, unknown>[] = Array.isArray(parsed.platforms) ? parsed.platforms : [];
      const entry = platforms.find((p) => p.platform === PLATFORM_NAME && (this.config.name === undefined || p.name === this.config.name));
      if (!entry) {
        this.log.warn(`autoDiscover: could not find this platform's block in ${configPath} to save "${name}"`);
        return;
      }
      const devices: DeviceConfig[] = Array.isArray(entry.devices) ? (entry.devices as DeviceConfig[]) : [];
      if (devices.some((d) => compactDeviceId(d.deviceId) === deviceId)) {
        return;
      }
      devices.push({ name, deviceId });
      entry.devices = devices;
      const tmp = `${configPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(parsed, null, 4));
      fs.renameSync(tmp, configPath);
      this.settings.devices.push({ name, deviceId });
      this.log.info(`autoDiscover: saved "${name}" (${deviceId}) to config.json`);
    } catch (err) {
      this.log.warn(`autoDiscover: failed to save "${name}" (${deviceId}) to config.json: ${(err as Error).message}`);
    }
  }

  private removedFilePath(): string {
    // Verified Plugins requirement: files only inside the Homebridge storage directory.
    return path.join(this.api.user.persistPath(), REMOVED_FILE);
  }

  private loadRemovedFromAccount(): void {
    try {
      const ids: unknown = JSON.parse(fs.readFileSync(this.removedFilePath(), 'utf8'));
      if (Array.isArray(ids)) {
        ids.filter((id): id is string => typeof id === 'string').forEach((id) => this.removedFromAccount.add(id));
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log.warn(`Could not read ${this.removedFilePath()}: ${(err as Error).message}`);
      }
    }
  }

  private saveRemovedFromAccount(): void {
    const file = this.removedFilePath();
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify([...this.removedFromAccount].sort()));
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) {
      this.log.warn(`Could not write ${file}: ${(err as Error).message}`);
    }
  }
}
