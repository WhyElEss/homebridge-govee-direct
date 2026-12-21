import type { Logging } from 'homebridge';

import type { LocalBus } from './bus.js';
import { buildControl, findCapability, isOnline, stateValues } from './govee/capabilities.js';
import { GoveeApiError, type GoveeClient } from './govee/client.js';
import type { Capability, CapabilityState, DeviceRef, EnumOption, GoveeDevice } from './govee/types.js';

/**
 * Answers the HomeKit layer's bus conversation (src/bus.ts) through Govee's documented
 * Platform API (docs/ADR.md, ADR-8). Where the API leaves a choice open, this does what the
 * govee2mqtt bridge did, because the HomeKit layer and its echo handling were measured and
 * tuned against govee2mqtt (wez/govee2mqtt 6f5a844, cited per rule below):
 *
 * - A light command is carried out one capability at a time, in govee2mqtt's order
 *   (src/service/hass.rs, mqtt_light_command): OFF -> powerSwitch 0; otherwise brightness,
 *   then an effect (which ends the command), then colour, then colour temperature, and
 *   powerSwitch 1 only when none of those was given.
 * - A colour or colour temperature command forgets the active scene; a scene command sets
 *   it (src/service/state.rs, set_active_scene).
 * - The device is polled 5 s after a command (state.rs: "the status returned by the platform
 *   API isn't guaranteed to be coherent with the command we just issued right away") and
 *   every `pollIntervalMs` (govee2mqtt: POLL_INTERVAL 900 s), and every successful poll is
 *   reported (state.rs poll_platform_api -> notify_of_state_change).
 * - A light report is `{"state":"ON","color_mode":"color_temp","brightness","color_temp",
 *   "effect"}` when colorTemperatureK is non-zero, else the `rgb` form with `color`; OFF is
 *   `{"state":"OFF"}` (src/hass_mqtt/light.rs notify_state).
 *
 * One deliberate difference, from Govee's documentation: while `online` is false the state is
 * "historical data and has no reference significance", so no state report is sent then.
 */

export const POST_CONTROL_POLL_MS = 5_000;

/** After a failed read of a scene list, how long until the next try. Our choice (docs/ADR.md, ADR-19). */
export const EFFECTS_RETRY_MS = 60_000;

/** Govee's answer for scenes on a device without them (measured 2026-11-27, ADR-7). */
const NO_SCENES_MESSAGE = 'devices not support this instance';

const MUSIC_PREFIX = 'Music: ';

export interface BridgeOptions {
  pollIntervalMs: number;
  postControlPollMs?: number;
}

export interface LightCommand {
  state?: string;
  brightness?: number;
  color_temp?: number;
  color?: { r: number; g: number; b: number };
  effect?: string;
}

/** 1 000 000 / x, as govee2mqtt's mired_to_kelvin and kelvin_to_mired (hass.rs), 0 for 0. */
export function reciprocalMega(x: number): number {
  return x === 0 ? 0 : Math.floor(1_000_000 / x);
}

function clampToRange(capability: Capability, value: number): number {
  const params = capability.parameters;
  if (params && params.dataType === 'INTEGER' && 'range' in params) {
    return Math.min(params.range.max, Math.max(params.range.min, Math.round(value)));
  }
  return Math.round(value);
}

/** Scene capabilities with ENUM options: the device's own list plus /device/scenes and /device/diy-scenes. */
function sceneCapabilities(caps: readonly Capability[]): Capability[] {
  return caps.filter((c) => (c.type === 'devices.capabilities.dynamic_scene' || c.type === 'devices.capabilities.mode')
    && c.parameters?.dataType === 'ENUM' && 'options' in c.parameters && c.parameters.options.length > 0);
}

function musicOptions(device: GoveeDevice): EnumOption[] {
  const music = findCapability(device.capabilities, 'musicMode');
  const params = music?.parameters;
  if (!params || params.dataType !== 'STRUCT' || !('fields' in params)) {
    return [];
  }
  return params.fields.find((f) => f.fieldName === 'musicMode')?.options ?? [];
}

/**
 * Effect names as govee2mqtt listed them (platform_api.rs list_scene_names): every scene option,
 * then "Music: <mode>" for each musicMode option, sorted by lower-case name with exact
 * duplicates dropped (state.rs sort_and_dedup_scenes).
 */
export function effectNames(device: GoveeDevice, sceneCaps: readonly Capability[]): string[] {
  const names: string[] = [];
  for (const cap of sceneCapabilities(sceneCaps)) {
    for (const option of (cap.parameters as { options: EnumOption[] }).options) {
      if (typeof option.name === 'string' && option.name.length > 0) {
        names.push(option.name);
      }
    }
  }
  for (const option of musicOptions(device)) {
    if (typeof option.name === 'string') {
      names.push(`${MUSIC_PREFIX}${option.name}`);
    }
  }
  names.sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));
  return names.filter((n, i) => i === 0 || n !== names[i - 1]);
}

/**
 * Folds a newer light command into one still waiting in the queue, so that only the
 * latest intent is carried out once the device's turn comes (docs/ADR.md, ADR-13). The
 * result is what the two would leave behind if sent one after the other: OFF replaces
 * everything and is replaced by any ON; an effect drops a pending colour or colour
 * temperature, and either of those drops a pending effect; a colour drops a pending
 * colour temperature and the other way round.
 */
export function mergeLightCommands(older: LightCommand, newer: LightCommand): LightCommand {
  if (newer.state === 'OFF' || older.state === 'OFF') {
    return { ...newer };
  }
  const merged: LightCommand = { ...older, ...newer };
  if (typeof newer.effect === 'string') {
    delete merged.color;
    delete merged.color_temp;
  }
  if (newer.color || typeof newer.color_temp === 'number') {
    delete merged.effect;
  }
  if (newer.color) {
    delete merged.color_temp;
  }
  if (typeof newer.color_temp === 'number') {
    delete merged.color;
  }
  return merged;
}

/** Shared by lights and humidifiers: serial commands, polling, reporting. */
abstract class DeviceLink {
  protected online: boolean | undefined;
  private queue: Promise<void> = Promise.resolve();
  /** A state read is waiting in the queue; a second request is answered by that one. */
  private pollQueued = false;
  private postControlTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;

  constructor(
    protected readonly api: GoveeClient,
    protected readonly bus: LocalBus,
    protected device: GoveeDevice,
    protected readonly id: string,
    protected readonly name: string,
    protected readonly log: Logging,
    protected readonly options: BridgeOptions,
  ) {}

  protected get ref(): DeviceRef {
    return { sku: this.device.sku, device: this.device.device };
  }

  updateDevice(device: GoveeDevice): void {
    this.device = device;
  }

  start(initialDelayMs: number): void {
    this.pollTimer = setTimeout(() => {
      this.poll();
      this.pollTimer = setInterval(() => this.poll(), this.options.pollIntervalMs);
    }, initialDelayMs);
  }

  stop(): void {
    clearTimeout(this.pollTimer);
    clearInterval(this.pollTimer);
    clearTimeout(this.postControlTimer);
  }

  /** Runs `work` after everything queued before it; failures are logged, never thrown. */
  protected enqueue(what: string, work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch((err) => {
      this.log.warn(`[${this.name}] ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  protected async control(instance: string, value: unknown): Promise<void> {
    const capability = findCapability(this.device.capabilities, instance);
    if (!capability) {
      throw new Error(`${this.device.sku} lists no ${instance} capability`);
    }
    await this.api.control(this.ref, buildControl(capability, value));
    this.log.debug(`[${this.name}] sent ${instance} = ${JSON.stringify(value)}`);
  }

  protected schedulePostControlPoll(): void {
    clearTimeout(this.postControlTimer);
    this.postControlTimer = setTimeout(() => this.poll(), this.options.postControlPollMs ?? POST_CONTROL_POLL_MS);
  }

  poll(): void {
    if (this.pollQueued) {
      return;
    }
    this.pollQueued = true;
    this.enqueue('state poll', async () => {
      this.pollQueued = false;
      const states = await this.api.getState(this.ref);
      this.online = isOnline(states);
      this.report(states);
    });
  }

  protected abstract report(states: CapabilityState[]): void;
}

export interface LightTopics {
  state: string;
  command: string;
  requestState: string;
  discovery: string;
  /** Optional: "online" / "offline" when Govee's online flag changes. */
  availability?: string;
}

export class LightLink extends DeviceLink {
  private activeScene: string | null = null;
  /** The last good answer of each scene endpoint; undefined until it has answered once. */
  private scenes?: Capability[];
  private diyScenes?: Capability[];
  private effectsRetryTimer?: NodeJS.Timeout;
  /** The current run of failed scene reads has been warned about. */
  private effectsFailureLogged = false;
  /** The light command waiting for its turn in the queue; newer ones are merged into it. */
  private pendingCommand: LightCommand | null = null;
  /** Online as last logged, so a change is logged once. */
  private loggedOnline: boolean | undefined;
  /** Online as last announced on the availability channel; the HomeKit layer starts out online. */
  private announcedOnline = true;

  constructor(
    api: GoveeClient, bus: LocalBus, device: GoveeDevice, id: string, name: string, log: Logging, options: BridgeOptions,
    private readonly topics: LightTopics,
  ) {
    super(api, bus, device, id, name, log, options);
  }

  onPublish(topic: string, payload: string): boolean {
    if (topic === this.topics.command) {
      let command: LightCommand;
      try {
        command = JSON.parse(payload);
      } catch {
        this.log.warn(`[${this.name}] ignoring an unparseable light command: ${payload}`);
        return true;
      }
      if (this.pendingCommand) {
        // Still waiting behind an earlier request: only the latest intent is carried out.
        this.pendingCommand = mergeLightCommands(this.pendingCommand, command);
        return true;
      }
      this.pendingCommand = command;
      this.enqueue('light command', () => {
        const next = this.pendingCommand ?? {};
        this.pendingCommand = null;
        return this.execute(next);
      });
      return true;
    }
    if (topic === this.topics.requestState) {
      this.poll();
      return true;
    }
    return false;
  }

  override stop(): void {
    super.stop();
    clearTimeout(this.effectsRetryTimer);
  }

  private get sceneCaps(): Capability[] {
    return [...this.device.capabilities, ...this.scenes ?? [], ...this.diyScenes ?? []];
  }

  /**
   * Reads the scene lists and announces the effect names; scenes are optional per device.
   * A failed read keeps what was read before, announces nothing and is tried again: a list
   * missing its scenes would take them out of HomeKit (docs/ADR.md, ADR-19).
   */
  refreshEffects(): void {
    clearTimeout(this.effectsRetryTimer);
    this.enqueue('effect list', async () => {
      try {
        this.scenes = await this.readScenes(() => this.api.getScenes(this.ref));
        this.diyScenes = await this.readScenes(() => this.api.getDiyScenes(this.ref));
      } catch (err) {
        const message = `[${this.name}] could not read the effect list, keeping the known one: ${err instanceof Error ? err.message : String(err)}`;
        if (this.effectsFailureLogged) {
          this.log.debug(message);
        } else {
          this.log.warn(message);
          this.effectsFailureLogged = true;
        }
        clearTimeout(this.effectsRetryTimer);
        this.effectsRetryTimer = setTimeout(() => this.refreshEffects(), EFFECTS_RETRY_MS);
        return;
      }
      if (this.effectsFailureLogged) {
        this.log.info(`[${this.name}] the effect list was read again`);
        this.effectsFailureLogged = false;
      }
      this.bus.report(this.topics.discovery, JSON.stringify({ effect_list: effectNames(this.device, this.sceneCaps), device: { model: this.device.sku } }));
    });
  }

  /** A device without scenes has an empty list; every other failure is thrown. */
  private async readScenes(read: () => Promise<Capability[]>): Promise<Capability[]> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof GoveeApiError && err.apiMessage === NO_SCENES_MESSAGE) {
        return [];
      }
      throw err;
    }
  }

  private async execute(command: LightCommand): Promise<void> {
    try {
      if (command.state === 'OFF') {
        await this.control('powerSwitch', 0);
        return;
      }
      let powerOn = true;
      if (typeof command.brightness === 'number') {
        await this.control('brightness', clampToRange(this.capability('brightness'), command.brightness));
        powerOn = false;
      }
      if (typeof command.effect === 'string') {
        await this.setScene(command.effect);
        return;
      }
      if (command.color) {
        const { r, g, b } = command.color;
        await this.control('colorRgb', ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff));
        this.activeScene = null;
        powerOn = false;
      }
      if (typeof command.color_temp === 'number') {
        await this.control('colorTemperatureK', clampToRange(this.capability('colorTemperatureK'), reciprocalMega(command.color_temp)));
        this.activeScene = null;
        powerOn = false;
      }
      if (powerOn) {
        await this.control('powerSwitch', 1);
      }
    } finally {
      this.schedulePostControlPoll();
    }
  }

  private capability(instance: string): Capability {
    const capability = findCapability(this.device.capabilities, instance);
    if (!capability) {
      throw new Error(`${this.device.sku} lists no ${instance} capability`);
    }
    return capability;
  }

  /** By name, case-insensitively, as govee2mqtt's set_scene_by_name. */
  private async setScene(name: string): Promise<void> {
    if (name.startsWith(MUSIC_PREFIX)) {
      const mode = name.slice(MUSIC_PREFIX.length);
      const option = musicOptions(this.device).find((o) => o.name === mode);
      if (option) {
        // sensitivity 100 and autoColor on, the values govee2mqtt always sent.
        await this.control('musicMode', { musicMode: option.value, sensitivity: 100, autoColor: 1 });
        this.activeScene = name;
        return;
      }
    }
    for (const cap of sceneCapabilities(this.sceneCaps)) {
      const option = (cap.parameters as { options: EnumOption[] }).options
        .find((o) => typeof o.name === 'string' && o.name.toLowerCase() === name.toLowerCase());
      if (option) {
        await this.api.control(this.ref, buildControl(cap, option.value));
        this.log.debug(`[${this.name}] sent ${cap.instance} = ${name}`);
        this.activeScene = name;
        return;
      }
    }
    throw new Error(`effect "${name}" is not available for this device`);
  }

  protected report(states: CapabilityState[]): void {
    if (this.online !== this.loggedOnline) {
      if (this.online === false) {
        this.log.info(`[${this.name}] Govee reports the device offline; its state is historical and is not used`);
      } else if (this.loggedOnline === false) {
        this.log.info(`[${this.name}] Govee reports the device online again`);
      }
      this.loggedOnline = this.online;
    }
    // No `online` capability counts as online, as Govee's documentation describes no other case.
    const online = this.online !== false;
    if (online !== this.announcedOnline && this.topics.availability) {
      this.announcedOnline = online;
      this.bus.report(this.topics.availability, online ? 'online' : 'offline');
    }
    if (!online) {
      return;
    }
    const v = stateValues(states);
    if (typeof v.get('powerSwitch') !== 'number') {
      // An empty value means "does not support query" (Govee, Get Device State); reading
      // it as 0 would show a lit lamp as off.
      this.log.debug(`[${this.name}] the state carries no power value; not reported`);
      return;
    }
    const num = (instance: string) => (typeof v.get(instance) === 'number' ? v.get(instance) as number : 0);
    let message: Record<string, unknown>;
    if (num('powerSwitch') === 0) {
      message = { state: 'OFF' };
    } else if (num('colorTemperatureK') !== 0) {
      message = { state: 'ON', color_mode: 'color_temp', brightness: num('brightness'),
        color_temp: reciprocalMega(num('colorTemperatureK')), effect: this.activeScene };
    } else {
      const rgb = num('colorRgb');
      message = { state: 'ON', color_mode: 'rgb', color: { r: (rgb >> 16) & 0xff, g: (rgb >> 8) & 0xff, b: rgb & 0xff },
        brightness: num('brightness'), effect: this.activeScene };
    }
    this.bus.report(this.topics.state, JSON.stringify(message));
  }
}

/** Channel names GoveeHumidifier uses (src/humidifier.ts). */
export function humidifierTopics(id: string) {
  return {
    powerState: `gv2mqtt/humidifier/${id}/state`,
    powerCommand: `gv2mqtt/switch/${id}/command/powerSwitch`,
    levelState: `gv2mqtt/number/${id}/state/manual`,
    levelCommand: `gv2mqtt/number/${id}/command/manual/1`,
    lightToggleState: `gv2mqtt/switch/${id}/nightlightToggle/state`,
    lightToggleCommand: `gv2mqtt/switch/${id}/command/nightlightToggle`,
    lightState: `gv2mqtt/light/${id}/state`,
    lightCommand: `gv2mqtt/light/${id}/command`,
    status: `gv2mqtt/sensor/sensor-${id}-gv2mqtt-status/attributes`,
    requestState: `gv2mqtt/${id}/request-platform-data`,
  };
}

/** Manual is workMode 1 on the H7140 (its capability list); the HomeKit layer sends only that mode. */
const MANUAL_WORK_MODE = 1;

export class HumidifierLink extends DeviceLink {
  private readonly topics: ReturnType<typeof humidifierTopics>;

  constructor(api: GoveeClient, bus: LocalBus, device: GoveeDevice, id: string, name: string, log: Logging, options: BridgeOptions) {
    super(api, bus, device, id, name, log, options);
    this.topics = humidifierTopics(id);
  }

  onPublish(topic: string, payload: string): boolean {
    const t = this.topics;
    const onOff = (text: string) => (text.trim().toUpperCase() === 'ON' ? 1 : 0);
    if (topic === t.powerCommand) {
      this.command('power', () => this.control('powerSwitch', onOff(payload)));
    } else if (topic === t.levelCommand) {
      this.command('mist level', () => this.control('workMode', { workMode: MANUAL_WORK_MODE, modeValue: Number(payload.trim()) }));
    } else if (topic === t.lightToggleCommand) {
      this.command('night light', () => this.control('nightlightToggle', onOff(payload)));
    } else if (topic === t.lightCommand) {
      this.command('night light colour', () => this.lightCommand(payload));
    } else if (topic === t.requestState) {
      this.poll();
    } else {
      return false;
    }
    return true;
  }

  private command(what: string, work: () => Promise<void>): void {
    this.enqueue(what, async () => {
      try {
        await work();
      } finally {
        this.schedulePostControlPoll();
      }
    });
  }

  private async lightCommand(payload: string): Promise<void> {
    const command = JSON.parse(payload) as LightCommand;
    if (typeof command.brightness === 'number') {
      const cap = findCapability(this.device.capabilities, 'brightness');
      await this.control('brightness', cap ? clampToRange(cap, command.brightness) : Math.round(command.brightness));
    }
    if (command.color) {
      const { r, g, b } = command.color;
      await this.control('colorRgb', ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff));
    }
  }

  protected report(states: CapabilityState[]): void {
    const t = this.topics;
    this.bus.report(t.status, JSON.stringify({ overall: { online: this.online ?? null } }));
    if (this.online === false) {
      return;
    }
    const v = stateValues(states);
    const power = v.get('powerSwitch');
    if (typeof power === 'number') {
      this.bus.report(t.powerState, power !== 0 ? 'ON' : 'OFF');
    }
    const work = v.get('workMode') as { workMode?: unknown; modeValue?: unknown } | undefined;
    if (work && work.workMode === MANUAL_WORK_MODE && typeof work.modeValue === 'number') {
      this.bus.report(t.levelState, String(work.modeValue));
    }
    const toggle = v.get('nightlightToggle');
    if (typeof toggle === 'number') {
      this.bus.report(t.lightToggleState, toggle !== 0 ? 'ON' : 'OFF');
      const rgb = typeof v.get('colorRgb') === 'number' ? v.get('colorRgb') as number : 0;
      const brightness = typeof v.get('brightness') === 'number' ? v.get('brightness') as number : 0;
      this.bus.report(t.lightState, JSON.stringify(toggle === 0 ? { state: 'OFF' } : {
        state: 'ON', color_mode: 'rgb', color: { r: (rgb >> 16) & 0xff, g: (rgb >> 8) & 0xff, b: rgb & 0xff }, brightness, effect: null,
      }));
    }
  }
}

/** Routes every bus publish to the link that owns its channel. */
export class DirectBridge {
  private readonly links: (LightLink | HumidifierLink)[] = [];

  constructor(
    private readonly api: GoveeClient,
    private readonly bus: LocalBus,
    private readonly log: Logging,
    private readonly options: BridgeOptions,
  ) {
    bus.handle((topic, payload) => {
      if (!this.links.some((link) => link.onPublish(topic, payload))) {
        this.log.debug(`bridge: no device handles ${topic}`);
      }
    });
  }

  addLight(device: GoveeDevice, id: string, name: string, topics: LightTopics): LightLink {
    const link = new LightLink(this.api, this.bus, device, id, name, this.log, this.options, topics);
    this.links.push(link);
    return link;
  }

  addHumidifier(device: GoveeDevice, id: string, name: string): HumidifierLink {
    const link = new HumidifierLink(this.api, this.bus, device, id, name, this.log, this.options);
    this.links.push(link);
    return link;
  }

  stop(): void {
    for (const link of this.links) {
      link.stop();
    }
  }
}

