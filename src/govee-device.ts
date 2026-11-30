import { EventEmitter } from 'node:events';
import type { Logger } from 'homebridge';
import type { Bus } from './bus.js';
import { ResolvedDeviceConfig } from './config.js';
import { buildEffectNames, NORMAL_LIGHT } from './effects.js';
import { hueSatToRgb, RGB, rgbToHueSat } from './color.js';

export type GoveeColorMode = 'adaptive' | 'rgb' | 'effect';

export interface GoveeDeviceState {
  isOn: boolean;
  brightness: number;
  mireds: number;
  hue: number;
  saturation: number;
  mode: GoveeColorMode;
  /** 1-based; matches the television accessory's Input identifiers. 1 = no effect. */
  effectIndex: number;
  /** Index 0 is always "Normal Light"; see buildEffectNames. */
  effectNames: string[];
  /** Whether triggerAlert() has been called without a matching restoreSnapshot() yet. */
  alertActive: boolean;
}

interface StateSnapshot {
  isOn: boolean;
  mode: GoveeColorMode;
  mireds: number;
  hue: number;
  saturation: number;
  brightness: number;
  effectIndex: number;
}

interface IncomingMessage {
  state?: string;
  brightness?: number;
  color_temp?: number;
  color?: { r: number; g: number; b: number };
  color_mode?: string;
  effect?: string;
}

/**
 * Which aspects of the light's appearance are waiting to be sent. Values are
 * not carried here - they are written straight into `state` so that onGet and
 * HomeKit are correct the instant the write lands; this only records what has
 * to end up in the next command.
 */
interface DesiredPatch {
  brightness?: boolean;
  /** Hue and/or saturation; flush decides color-vs-white from them. */
  colorWheel?: boolean;
  colorTemp?: boolean;
}

interface DiscoveryConfigMessage {
  effect_list?: unknown;
  /** gv2mqtt fills `model` with the Govee SKU (src/hass_mqtt/base.rs). */
  device?: { model?: unknown };
}

/**
 * How long to sit on an Adaptive Lighting color-temperature nudge before
 * acting on it. HAP-NodeJS calls the SET handler on its minute schedule and
 * again for every Brightness change (AdaptiveLightingController, a dry
 * scheduleNextUpdate per brightness write), so a slider drag brings a write
 * per step. Each pending nudge is replaced by the next, and only the last
 * one asks Govee for the lamp's state (askThenNudge) - one state read per
 * gesture, not one per step. AL drifts a few mireds a minute, so the delay
 * is invisible.
 */
const AL_PUBLISH_DELAY_MS = 5000;

/**
 * Minimum change in mireds since the last color_temp we actually sent for
 * an AL nudge to be worth publishing at all. AL drifts a few mireds a
 * minute; a sub-5-mired step is imperceptible, and every skipped command is
 * one less thing sitting in Govee's cloud pipeline for a physical button
 * press to race against.
 */
const AL_MIN_NUDGE_DELTA_MIREDS = 5;

/**
 * How long to wait for gv2mqtt's answer to the state request that precedes
 * every Adaptive Lighting nudge (see askThenNudge). gv2mqtt answers with one
 * Platform API call, about a second; with no answer the nudge is skipped and
 * the next one asks again.
 */
const AL_STATE_CHECK_TIMEOUT_MS = 10000;

/**
 * A controller-context color-temperature write arriving within this window
 * after an Adaptive Lighting transition was (re)written by iOS (see
 * noteAdaptiveLightingConfigured) is the immediate, synchronous follow-up
 * of that (re)configuration - i.e. a scene/automation deliberately
 * switching the lamp (back) to Adaptive Lighting - not one of the
 * background minute-ticks the controller keeps firing regardless of mode.
 */
const AL_ACTIVATION_WINDOW_MS = 5000;

/**
 * A scene delivers its characteristic writes as one near-simultaneous
 * batch, with no guaranteed ordering. A redundant Lightbulb On=true that
 * lands within this window of an effect/color command we just published is
 * treated as part of the same scene batch (e.g. a color scene whose On
 * write arrived after its Hue/Saturation writes) rather than as a
 * standalone "switch back to normal light" signal - without this, a scene
 * that sets a color or effect would wipe its own result whenever its On
 * write happened to arrive last.
 */
const SCENE_BATCH_GRACE_MS = 2000;

/**
 * The coalescing window for everything about the light's appearance -
 * brightness, the color wheel, a deliberate color temperature. The first
 * write opens the window, every write inside it merges into one pending
 * patch, and one command goes out when it closes.
 *
 * **Fixed, not sliding.** The timer is only armed when none is running, so a
 * continuous drag still reaches the lamp at a bounded rate instead of going
 * silent until the finger stops. This is the mistake v0.7.7 made: it
 * rescheduled the timer on every write, which collapses a burst only while
 * the writes are closer together than the window. Home's slider writes
 * arrive roughly every 250ms, so a 100ms sliding window published every
 * single one - a drag captured on 2026-09-02 11:31 still produced nine
 * commands, four of them repeats of a value already sent. Each becomes its
 * own Govee API call, and the lamp visibly steps through the queue.
 *
 * Longer than the 80ms the same design uses in homebridge-yeelight-wifi,
 * which talks to a lamp on the LAN that answers in ~90ms; here every command
 * is a cloud round trip of about a second.
 */
const COALESCE_MS = 350;

/**
 * Brightness writes closer together than this are one burst from the home
 * hub, not a finger. The Home app streams a drag at one write every
 * 210-270 ms; the hub (the living-room Apple TV) sometimes holds a whole drag
 * back and delivers it in one go, out of order. Measured on this bridge on
 * 2026-10-12: 15:21:47 from off, 2, 52, 52, 42 (each with On=true) 40, 9 and
 * 8 ms apart for a drag to about 50; 15:29:40 from 42, 90, 81, 44, 90, 9-12 ms
 * apart for a drag to 90. 30 ms, the threshold of homebridge-yeelight-wifi,
 * would have split the first one.
 */
const HUB_BURST_GAP_MS = 100;

/**
 * Quiet time after which a hub burst is over and HomeKit is told the value
 * kept. Three gaps, the same proportion as homebridge-yeelight-wifi.
 */
const HUB_BURST_END_MS = 300;

/**
 * The value a hub burst lands on: the furthest one in the direction the
 * values went from where the lamp stood when the burst began (0 for a lamp
 * that was off), or the last one when they went both ways. Neither end of a
 * burst is reliably where the finger stopped - of the bursts whose end the
 * owner reported, the first value was 2 for a drag to ~50 and the last 42;
 * in homebridge-yeelight-wifi the first was right three times of four and
 * the last twice. The furthest value was right every time.
 */
export function hubBurstChoice(base: number, values: readonly number[]): number {
  if (values.every((v) => v >= base)) {
    return Math.max(...values);
  }
  if (values.every((v) => v <= base)) {
    return Math.min(...values);
  }
  return values[values.length - 1];
}

const DEFAULT_STATE: GoveeDeviceState = {
  isOn: false,
  brightness: 100,
  mireds: 250,
  hue: 0,
  saturation: 0,
  mode: 'adaptive',
  effectIndex: 1,
  effectNames: buildEffectNames(null),
  alertActive: false,
};

/**
 * Owns the cached state for one physical Govee light and talks to it over the
 * shared MQTT connection. Replaces the `global.govee` object that the original
 * mqttthing config used to share state between its two accessories.
 */
// Typed events: the interface below declares this class's on()/emit() overloads.
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class GoveeDevice extends EventEmitter {
  private state: GoveeDeviceState = { ...DEFAULT_STATE };
  private pendingHueSat: { hue?: number; saturation?: number } | null = null;
  private flushTimer?: NodeJS.Timeout;
  /**
   * What the user has touched but we have not sent yet. Merged, not queued:
   * a second write to the same aspect inside the window replaces the first
   * rather than adding a command. Null when nothing is pending.
   */
  private desired: DesiredPatch | null = null;
  /**
   * The last value we asked the device for, per property, stamped when the
   * command went out. Used to recognise that device's report as our own
   * command coming back - see accepts().
   */
  private readonly commanded = new Map<string, { at: number }>();
  /**
   * The brightness this device had when the current burst of slider writes
   * started, or null when no burst is pending. What "the user really changed
   * the brightness" is measured against at flush time - an individual write
   * mid-drag says nothing, and a drag that ends where it began (Home resends
   * the same value freely) must not count as a change and cancel a running
   * effect.
   */
  private brightnessBeforeBurst: number | null = null;
  /**
   * The hub burst in progress (see HUB_BURST_GAP_MS): where the lamp stood
   * when it began, every value it has carried, the one kept, and the last
   * Adaptive Lighting temperature dropped while it was open. The timer runs
   * only from the second write on, i.e. only once a burst is certain.
   */
  private lastBrightnessWriteAt = Number.NEGATIVE_INFINITY;
  /**
   * Where the lamp stood before the current gesture's first On or
   * Brightness write: a burst toward 0 may carry its On=false ahead of its
   * first Brightness, and by then the lamp is already off.
   */
  private lastLevelWriteAt = Number.NEGATIVE_INFINITY;
  private levelBeforeWrites = 0;
  private hubBurstBase = 0;
  private hubBurstValues: number[] = [];
  private hubBurstKept = 0;
  private hubBurstTimer?: NodeJS.Timeout;
  private droppedAlMireds: number | null = null;
  private alPublishTimer?: NodeJS.Timeout;
  /** The nudge waiting for gv2mqtt to say whether the lamp is still on - see askThenNudge. */
  private alStateCheck: { timer: NodeJS.Timeout; mireds: number } | null = null;
  private lastAlConfiguredAt = 0;
  private lastColorCommandAt = 0;
  private lastHeardAt = 0;
  /**
   * A color chosen on a light that was ALREADY off - a deliberate "next time
   * this comes on, come on like this", which is what the user is doing when
   * they switch the lamp off, pick a color, and only then reach for the
   * power or brightness control. That intent has no natural deadline (they
   * look at the tile, then act), so unlike lastColorCommandAt it is a flag
   * rather than a timestamp. The color of a lamp that was switched off while
   * lit is deliberately NOT remembered this way: turning that one back on
   * still returns it to normal light, which is what the Adaptive-Lighting
   * scene handling relies on. Cleared by resetToNormalLight(), i.e. by
   * anything that deliberately puts the lamp back to normal light.
   */
  private colorChosenWhileOff = false;
  private lastSentMireds = -1;
  private snapshot: StateSnapshot | null = null;

  /**
   * Stable name<->identifier mapping, shared by this device's own effectIndex
   * bookkeeping and by EffectsAccessory's InputSource Identifier values, so
   * both agree on what a given number means. An identifier is assigned once,
   * the first time its name is seen, and never reassigned - Govee's API
   * doesn't guarantee effect_list order stays the same between discovery
   * refreshes, and reassigning identifiers by array position on every
   * refresh let the same number silently point at a different effect,
   * desyncing Home's own Input cache (entries could vanish from its UI even
   * though the underlying InputSource services were all present and
   * correct).
   */
  private readonly identifierByName = new Map<string, number>();
  private readonly nameByIdentifier = new Map<number, string>();
  private nextIdentifier = 1;
  private effectsAreReal = false;
  /** Govee SKU from gv2mqtt's discovery config (or the accessory cache); null until known. */
  private modelName: string | null = null;
  /** Govee's own online flag, from DirectBridge's availability channel (ADR-15). */
  private online = true;

  constructor(
    private readonly client: Bus,
    public readonly config: ResolvedDeviceConfig,
    private readonly optimisticCacheMs: number,
    private readonly log: Logger,
  ) {
    super();

    this.identifierForName(NORMAL_LIGHT); // guarantee it's always identifier 1

    this.client.subscribe(config.stateTopic, (err) => {
      if (err) {
        this.log.error(`[${config.name}] failed to subscribe to ${config.stateTopic}: ${err.message}`);
      }
    });
    this.client.subscribe(config.discoveryConfigTopic, (err) => {
      if (err) {
        this.log.warn(
          `[${config.name}] failed to subscribe to ${config.discoveryConfigTopic}: ${err.message}` +
            ' (real per-device effect list will be unavailable; falling back to the built-in list)',
        );
      }
    });
    this.client.on('message', (topic, payload) => {
      if (topic === config.stateTopic) {
        // A report that answers an Adaptive Lighting nudge's question carries
        // the lamp's old temperature. Telling HomeKit that and then the new
        // one a moment later was two contradicting events per step; the
        // settle below tells it once, whatever it decides.
        const answersNudge = this.alStateCheck !== null;
        this.handleMessage(payload.toString(), answersNudge);
        this.settleAlStateCheck();
      } else if (topic === config.discoveryConfigTopic) {
        this.handleDiscoveryConfig(payload.toString());
      } else if (config.availabilityTopic && topic === config.availabilityTopic) {
        this.handleAvailability(payload.toString().trim() === 'online');
      }
    });

    if (config.turnOffOnStartup) {
      setTimeout(() => this.publishPowerOff(), config.turnOffOnStartupDelayMs);
    }
  }

  getState(): GoveeDeviceState {
    return { ...this.state };
  }

  /** False while Govee reports the device offline; HomeKit then shows it as not responding. */
  get isOnline(): boolean {
    return this.online;
  }

  /**
   * A HomeKit write that met an offline device: nothing is sent (Govee answers "Device is
   * offline", measured 2026-11-27), but the state is read now, so the next tap works as soon
   * as Govee sees the device again rather than after the next scheduled read.
   */
  refusedWhileOffline(what: string): void {
    this.log.info(`[${this.config.name}] Govee reports the device offline; ${what} not sent`);
    this.client.publish(this.config.requestStateTopic, 'PRESS');
  }

  private handleAvailability(online: boolean): void {
    if (online === this.online) {
      return;
    }
    this.online = online;
    if (!online && this.alStateCheck) {
      // The read this nudge was waiting for found the lamp offline: no state will follow.
      this.cancelAlStateCheck();
      this.log.info(`[${this.config.name}] Govee reports the lamp offline; Adaptive Lighting nudge not sent`);
    }
    this.emit('change', this.getState());
  }

  /** Looks up (assigning on first use) the stable 1-based identifier for an effect name. */
  identifierForName(name: string): number {
    let id = this.identifierByName.get(name);
    if (id === undefined) {
      // One past the highest handed out so far, rather than `size + 1`: a
      // catalog restored from the accessory cache can have gaps (a name that
      // has since disappeared from Govee's list), and `size + 1` would then
      // hand out an identifier that is already in use.
      id = this.nextIdentifier;
      this.nextIdentifier += 1;
      this.identifierByName.set(name, id);
      this.nameByIdentifier.set(id, name);
    }
    return id;
  }

  /**
   * True once this device's real effect list is known - either discovered
   * from gv2mqtt this run, or restored from the accessory cache. False means
   * we are still on FALLBACK_EFFECT_NAMES and nothing should be persisted.
   */
  get effectsDiscovered(): boolean {
    return this.effectsAreReal;
  }

  /** The Govee SKU, e.g. "H6022"; null until gv2mqtt's discovery config or the cache has told us. */
  get model(): string | null {
    return this.modelName;
  }

  /** Reinstates the SKU saved with the effect catalog, so labels are right from the first publish. */
  restoreModel(model: string): void {
    this.modelName = model;
  }

  /** The catalog to persist: the full effect list plus the numbering Home knows. */
  effectCatalog(): { effectNames: string[]; identifiers: Record<string, number> } {
    return {
      effectNames: this.state.effectNames,
      identifiers: Object.fromEntries(this.identifierByName),
    };
  }

  /**
   * Reinstates a catalog saved on a previous run, before any HomeKit service
   * is built from it. Two things have to come back, not one:
   *
   *  - the effect list, so the accessory is published with its real inputs
   *    instead of FALLBACK_EFFECT_NAMES. Starting from the fallback and
   *    swapping to the real list ~17s later is a change of the bridge's
   *    configuration, and HomeKit answers a changed configuration by
   *    re-reading every service the bridge has.
   *  - the name->identifier map, which is the part that must not be
   *    recomputed. Identifiers are handed out in first-seen order, so
   *    seeding from the real list would number the effects differently than
   *    the run that populated Home's own input cache - exactly the
   *    desynchronisation d18342b exists to prevent. Restoring the map
   *    reproduces the numbering Home already has, fallback-derived quirks
   *    and all.
   */
  restoreEffectCatalog(effectNames: string[], identifiers: Record<string, number>): void {
    if (effectNames.length === 0 || Object.keys(identifiers).length === 0) {
      return;
    }
    this.identifierByName.clear();
    this.nameByIdentifier.clear();
    this.nextIdentifier = 1;
    for (const [name, id] of Object.entries(identifiers)) {
      this.identifierByName.set(name, id);
      this.nameByIdentifier.set(id, name);
      this.nextIdentifier = Math.max(this.nextIdentifier, id + 1);
    }
    this.identifierForName(NORMAL_LIGHT); // guarantee it exists even in an odd catalog
    this.state.effectNames = effectNames;
    this.effectsAreReal = true;
    this.log.debug(
      `[${this.config.name}] Restored ${effectNames.length - 1} effect(s) and their identifiers from the accessory cache`,
    );
  }

  /** Reverse of identifierForName; undefined if that identifier hasn't been assigned yet. */
  nameForIdentifier(id: number): string | undefined {
    return this.nameByIdentifier.get(id);
  }

  /**
   * Called by LightAccessory whenever iOS (re)writes the Adaptive Lighting
   * transition (observed via the ActiveTransitionCount characteristic's
   * change event) - the only signal, in the controller's AUTOMATIC mode,
   * that a scene/automation just deliberately turned Adaptive Lighting on
   * for this lamp. The controller synchronously follows the (re)write with
   * a color-temperature SET; setColorTemperature uses this timestamp to
   * tell that deliberate activation apart from a background nudge and exit
   * an active effect/color mode for it.
   */
  noteAdaptiveLightingConfigured(): void {
    this.lastAlConfiguredAt = Date.now();
    this.log.debug(`[${this.config.name}] Adaptive Lighting transition (re)configured by a controller`);
  }

  /**
   * Whether a device-reported value for one property should be believed, or
   * dropped as our own command coming back at us. Two reasons to drop it:
   *
   *  - something newer for that property is still sitting in `desired`,
   *    waiting to go out. Whatever the device is telling us is by definition
   *    older than what the user has already asked for.
   *  - we commanded that property within `optimisticCacheMs`. gv2mqtt's
   *    reports run several seconds behind and arrive out of order - one drag
   *    on 2026-09-02 was answered with 94, 53, 22, 31, 21 in that order,
   *    long after we had settled on 20 - so anything inside the window is
   *    untrustworthy whether or not it matches what we asked for.
   *
   * That last point is where this deliberately differs from the same gate in
   * homebridge-yeelight-wifi, which lets a *differing* value through as a
   * genuine out-of-band change. A Yeelight answers on the LAN in about 90ms,
   * so a differing value really is news; here it is far more often a stale
   * report still working its way out of Govee's cloud, and believing it
   * snaps the slider back to a position the finger already left.
   *
   * Scoping it per property is the improvement over the blanket window this
   * replaces: a brightness drag no longer blinds us to a color change made
   * in the Govee app at the same moment.
   */
  private accepts(prop: 'on' | 'brightness' | 'color_temp' | 'color' | 'effect'): boolean {
    if (this.desired) {
      if (prop === 'brightness' && this.desired.brightness) {
        return false;
      }
      if ((prop === 'color' || prop === 'color_temp') && (this.desired.colorWheel || this.desired.colorTemp)) {
        return false;
      }
    }
    const commanded = this.commanded.get(prop);
    if (!commanded) {
      return true;
    }
    return Date.now() - commanded.at >= this.optimisticCacheMs;
  }

  private publish(payload: Record<string, unknown>): void {
    if (typeof payload.color_temp === 'number') {
      // Remember the last color temperature actually sent to the device, so
      // deferred AL nudges can skip re-sending an imperceptible change.
      this.lastSentMireds = payload.color_temp;
    }
    // Stamped as the command goes out, not when the device confirms it: a
    // report of the change can arrive before the confirmation, and anything
    // stamped later would be too late to recognise it as an echo.
    const at = Date.now();
    this.commanded.set('on', { at });
    for (const prop of ['brightness', 'color_temp', 'color', 'effect']) {
      if (payload[prop] !== undefined) {
        this.commanded.set(prop, { at });
      }
    }
    this.log.debug(`[${this.config.name}] Command: ${JSON.stringify(payload)}`);
    this.client.publish(this.config.commandTopic, JSON.stringify(payload));
  }

  private markLocalChange(): void {
    // A nudge still waiting for the lamp's state was computed before this
    // command and must not land on top of it.
    this.cancelAlStateCheck();
  }

  // The four gv2mqtt command shapes this plugin ever sends. gv2mqtt only
  // issues an explicit power-on for a bare {state:"ON"}; color_temp/color/
  // brightness fields each map onto their own Govee API call instead (which
  // still wakes a sleeping lamp - which is why every AL nudge asks first, see askThenNudge).
  private publishPowerOff(): void {
    this.publish({ state: 'OFF' });
  }

  private publishColorTemp(mireds: number, brightness?: number): void {
    if (brightness === undefined) {
      this.publish({ state: 'ON', color_temp: mireds });
    } else {
      this.publish({ state: 'ON', color_temp: mireds, brightness });
    }
  }

  private publishRgb(color: RGB, brightness: number): void {
    this.lastColorCommandAt = Date.now();
    this.publish({ state: 'ON', color, brightness });
  }

  private publishEffect(name: string): void {
    this.lastColorCommandAt = Date.now();
    this.publish({ state: 'ON', effect: name });
  }

  /**
   * Merges one aspect of the light's appearance into the pending patch and
   * arms the coalescing window if it isn't already running. See
   * COALESCE_MS for why the timer is fixed rather than rescheduled.
   */
  private queueAppearance(patch: DesiredPatch): void {
    this.desired = { ...(this.desired ?? {}), ...patch };
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushAppearance(), COALESCE_MS);
    }
  }

  /**
   * Drops whatever appearance change is pending. Used by the paths that
   * publish a complete command of their own (power, effects, alerts) and so
   * already carry, or deliberately override, everything the patch held.
   */
  private discardPendingAppearance(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.desired = null;
    this.brightnessBeforeBurst = null;
  }

  /**
   * Turns the pending patch into exactly one command. Everything the user
   * touched inside the window rides along: a gesture that changed the color
   * and the brightness is one command, not two.
   */
  private flushAppearance(): void {
    this.flushTimer = undefined;
    const patch = this.desired;
    const before = this.brightnessBeforeBurst;
    this.desired = null;
    this.brightnessBeforeBurst = null;
    if (!patch) {
      return;
    }

    if (!this.state.isOn) {
      // Switched off (physical button, HomeKit, an alert) while the window
      // was open. Every command shape carries state:"ON", so sending one
      // now would light the lamp back up. A color picked on a lamp that was
      // already off is remembered instead - see colorChosenWhileOff.
      this.log.debug(`[${this.config.name}] Dropping deferred appearance change - the light is off`);
      return;
    }

    const payload: Record<string, unknown> = { state: 'ON' };

    if (patch.colorWheel) {
      if (this.state.mode === 'rgb') {
        payload.color = this.currentRgb();
      } else {
        payload.color_temp = this.state.mireds;
      }
    } else if (patch.colorTemp) {
      payload.color_temp = this.state.mireds;
    } else if (patch.brightness && this.state.mode === 'effect') {
      if (before === this.state.brightness) {
        // HomeKit resends the last-known brightness right after turning a
        // light on (e.g. as part of the same automation transaction that
        // also just selected an effect via the Effects accessory), and a
        // drag can end back where it started. Treat either as the no-op it
        // is, not as the user explicitly backing out of the effect.
        this.log.debug(`[${this.config.name}] flushAppearance: no-op brightness resend, staying in effect mode`);
        return;
      }
      this.log.debug(`[${this.config.name}] flushAppearance: exiting effect mode (real brightness change)`);
      this.resetToNormalLight();
      payload.color_temp = this.state.mireds;
    }

    if (patch.brightness || payload.color !== undefined || payload.color_temp !== undefined) {
      // gv2mqtt maps each field onto its own Govee API call, so brightness
      // only rides along when it was actually touched - or when the command
      // sets a color/temperature anyway, where Govee needs it to scale the
      // result.
      payload.brightness = this.state.brightness;
    }

    this.publish(payload);
    this.emit('change', this.getState());
  }

  /**
   * The device-facing RGB for the currently cached hue and saturation, at
   * **full value**. Brightness is a separate field in every command shape
   * (and a separate Govee API call behind gv2mqtt): the device stores hue
   * and level independently, which is visible on the wire - through a
   * brightness drag on 2026-09-02 the reports kept `color:{r:128,g:0,b:255}`
   * unchanged while `brightness` walked 94 -> 53 -> 31 -> 22 -> 21. Scaling
   * the RGB by brightness as well, which is what this plugin used to do,
   * bakes the level into the color channel and then dims it a second time -
   * a color picked at 17% went out as `{"color":{"r":22,"g":0,"b":43"},
   * "brightness":17}`. Same conclusion as homebridge-yeelight-wifi, which
   * sends hue/saturation and ignores rgb entirely.
   */
  private currentRgb(): RGB {
    return hueSatToRgb(this.state.hue, this.state.saturation, 100);
  }

  /** Back to plain (non-effect) light mode; what "on" means unless an effect is chosen. */
  private resetToNormalLight(): void {
    this.state.mode = 'adaptive';
    this.state.effectIndex = 1;
    this.colorChosenWhileOff = false;
  }

  private handleMessage(payload: string, quiet = false): void {
    this.log.debug(`[${this.config.name}] Report: ${payload}`);
    let msg: IncomingMessage;
    try {
      msg = JSON.parse(payload);
    } catch {
      this.log.warn(`[${this.config.name}] ignoring an unparseable report: ${payload}`);
      return;
    }

    this.applyReportedState(msg, msg.state === 'ON');
    if (!quiet) {
      this.emit('change', this.getState());
    }
  }

  private applyReportedState(msg: IncomingMessage, reportedOn: boolean): void {
    this.state.isOn = reportedOn;
    if (!this.state.isOn && this.accepts('effect')) {
      // Only trust an "off" report enough to reset mode/effect bookkeeping
      // once we're past the optimistic window. Govee's state shows a command
      // about 1-2 s after it (docs/ADR.md, ADR-10), so a read inside the
      // window can still predate it - reflect isOn either way, but don't let
      // such a read wipe out an effect selection that was just made.
      this.resetToNormalLight();
    }

    if (!this.state.isOn) {
      return;
    }

    // Each property is judged on its own now (see accepts): a report that
    // is only echoing the brightness we just sent can still tell us about a
    // color someone changed in the Govee app at the same moment.
    if (this.accepts('effect') && this.accepts('color') && this.accepts('color_temp')) {
      if (msg.effect) {
        this.state.mode = 'effect';
        this.state.effectIndex = this.identifierForName(msg.effect);
      } else {
        this.state.mode = msg.color_mode === 'rgb' ? 'rgb' : 'adaptive';
        this.state.effectIndex = 1;
        if (typeof msg.color_temp === 'number') {
          this.state.mireds = msg.color_temp;
        }
        if (msg.color_mode === 'rgb' && msg.color) {
          const hs = rgbToHueSat(msg.color.r, msg.color.g, msg.color.b);
          this.state.hue = hs.hue;
          this.state.saturation = hs.saturation;
        }
      }
    }
    if (typeof msg.brightness === 'number' && this.accepts('brightness')) {
      this.state.brightness = msg.brightness;
    }
  }

  /**
   * gv2mqtt fetches this device's real scene/music/DIY effect list from
   * Govee's own API (per the SKU's supported scene library plus the
   * account's DIY scenes) and republishes it here as part of its Home
   * Assistant MQTT discovery config for the light entity. Neither this topic
   * nor the state topic is retained, so this only arrives after gv2mqtt's own
   * startup or after it sees a Home Assistant "birth" message (see
   * GoveeGv2MqttPlatform's refreshStateOnConnect).
   */
  private handleDiscoveryConfig(payload: string): void {
    if (!payload) {
      // Empty payload is Home Assistant's convention for "entity removed";
      // keep whatever effect list we already have rather than clearing it.
      return;
    }
    let cfg: DiscoveryConfigMessage;
    try {
      cfg = JSON.parse(payload);
    } catch {
      this.log.warn(`[${this.config.name}] ignoring unparseable discovery config payload`);
      return;
    }
    const model = cfg.device?.model;
    const modelChanged = typeof model === 'string' && model.length > 0 && model !== this.modelName;
    if (modelChanged) {
      this.modelName = model;
    }

    const names = Array.isArray(cfg.effect_list)
      ? cfg.effect_list.filter((n): n is string => typeof n === 'string' && n.length > 0)
      : [];
    const current = this.state.effectNames.slice(1);
    if (names.length === 0 || (current.length === names.length && current.every((n, i) => n === names[i]))) {
      if (modelChanged) {
        this.emit('change', this.getState());
      }
      return;
    }

    this.state.effectNames = buildEffectNames(names);
    this.effectsAreReal = true;
    for (const effectName of this.state.effectNames) {
      this.identifierForName(effectName);
    }
    this.log.info(`[${this.config.name}] Discovered ${names.length} real effect(s) from Govee`);
    this.emit('change', this.getState());
  }

  /**
   * One line per write HomeKit sends this device, in arrival order, with the
   * time since the previous one. The home hub sometimes holds a whole slider
   * drag back and delivers it in one go, out of order; without this line
   * nothing in the log shows which values arrived or in what order.
   * Adaptive Lighting's own temperature writes are not HomeKit's and are not
   * logged here.
   */
  heard(characteristic: string, value: unknown): void {
    const now = Date.now();
    const gap = this.lastHeardAt ? now - this.lastHeardAt : 0;
    this.lastHeardAt = now;
    this.log.info(`[${this.config.name}] HomeKit set ${characteristic}=${String(value)} (+${gap} ms)`);
  }

  setOn(on: boolean, source: 'lightbulb' | 'tv' = 'lightbulb'): void {
    const sinceLastWrite = this.noteLevelWrite();
    const wasOn = this.state.isOn;
    this.log.debug(`[${this.config.name}] setOn(${on}) from ${source} - wasOn=${wasOn}, mode=${this.state.mode}`);

    if (on && wasOn) {
      if (
        source === 'lightbulb' &&
        this.state.mode !== 'adaptive' &&
        !this.state.alertActive &&
        Date.now() - this.lastColorCommandAt > SCENE_BATCH_GRACE_MS
      ) {
        // A redundant ON written to the Lightbulb itself while an effect or
        // color is active: this is how the original mqttthing config let a
        // scene pull the lamp back to normal light/Adaptive Lighting - a
        // scene that includes this lamp always writes On=true, and it's the
        // only write from an "Adaptive Lighting" scene that's guaranteed to
        // arrive (iOS skips rewriting the AL transition often enough that
        // relying on it alone proved flaky). Effect automations are
        // unaffected: they drive the Effects TV accessory, whose redundant
        // Active goes through the 'tv' no-op below, and a color/effect
        // command published within the last couple of seconds exempts this
        // ON as part of that same scene batch (see SCENE_BATCH_GRACE_MS).
        // An active alert also wins - its restore handles cleanup.
        this.log.debug(
          `[${this.config.name}] setOn: redundant Lightbulb ON while in ${this.state.mode} mode - returning to normal light`,
        );
        this.markLocalChange();
        this.discardPendingAppearance();
        this.resetToNormalLight();
        this.fullBrightnessUnlessGiven();
        this.publishColorTemp(this.state.mireds, this.state.brightness);
        this.emit('change', this.getState());
        return;
      }
      if (source === 'lightbulb' && this.state.mode === 'adaptive' && !this.state.alertActive
        && sinceLastWrite >= HUB_BURST_GAP_MS) {
        // "On" for a lamp we believe is lit in normal light. A press of the
        // lamp's own button reaches us only with the next state read, up to
        // pollIntervalMs later, so the lamp may be dark: without a command a
        // Siri "turn on" or an automation did nothing then. A bare ON is only
        // a power switch - it changes neither brightness nor colour - and
        // DirectBridge folds it into a command still waiting for the lamp.
        // Not inside a hub burst, whose Brightness writes light the lamp.
        this.log.debug(`[${this.config.name}] setOn: already on as far as we know; switching it on anyway`);
        this.markLocalChange();
        this.publish({ state: 'ON' });
        return;
      }
      // Redundant "on" from the Effects TV (HomeKit doesn't guarantee
      // whether Active or ActiveIdentifier arrives first, so a TV "on" must
      // never reset a just-selected effect), inside a hub burst, or while
      // an alert is active.
      this.log.debug(`[${this.config.name}] setOn: no-op (already on)`);
      return;
    }

    if (!on && !wasOn && sinceLastWrite < HUB_BURST_GAP_MS) {
      // A hub burst toward 0 carries On=false with every Brightness write;
      // the first one already switched the lamp off, and each repeat would
      // be another cloud call.
      this.log.debug(`[${this.config.name}] setOn: no-op (already off, inside a hub burst)`);
      return;
    }

    if (on) {
      this.fullBrightnessUnlessGiven();
    }
    this.markLocalChange();
    this.state.isOn = on;

    if (on && this.state.mode === 'rgb' && this.colorChosenWhileOff) {
      // Coming on in a color that was picked while this lamp was off.
      // resolveHueSat can only record such a choice - publishing it there
      // would wake a lamp the user left off - so without this the usual
      // resetToNormalLight()/publishColorTemp() below would overwrite the
      // color with white before it was ever sent. That is what the user
      // saw: red at 100% on an off lamp came up as plain Adaptive Lighting,
      // with no color command on the wire at all.
      //
      // No deadline on the intent: picking a color and then reaching for
      // the power or brightness control is one action to the user, however
      // long they take over it. It survives only until the light next comes
      // on, or until something deliberately returns the lamp to normal
      // light (see resetToNormalLight).
      this.discardPendingAppearance();
      this.colorChosenWhileOff = false;
      this.publishRgb(this.currentRgb(), this.state.brightness);
      this.emit('change', this.getState());
      return;
    }

    this.discardPendingAppearance();
    this.resetToNormalLight();
    if (on) {
      this.publishColorTemp(this.state.mireds, this.state.brightness);
    } else {
      this.publishPowerOff();
    }
    this.emit('change', this.getState());
  }


  /**
   * A Brightness write from HomeKit. The first write of a hub burst goes
   * through at once, like any other; each later one is folded into the
   * burst, and when that moves the value kept, the new one replaces it in
   * the pending command - normally before the coalescing window has closed.
   * When the burst is over, 'brightnessSettled' tells HomeKit the value kept:
   * the hub holds the last value it heard, and the only Brightness it hears
   * from us during a burst from off is the first one, pushed by setOn while
   * HAP still holds the old value (reproduced with HAP-NodeJS 2.2.2's own
   * write path) - which is why the slider sat at 2 over a lamp lit at 42.
   */
  setBrightness(brightness: number): void {
    const rounded = Math.round(brightness);
    this.noteLevelWrite();
    const now = Date.now();
    const gap = now - this.lastBrightnessWriteAt;
    this.lastBrightnessWriteAt = now;

    if (gap >= HUB_BURST_GAP_MS) {
      this.hubBurstBase = this.levelBeforeWrites;
      this.hubBurstValues = [rounded];
      this.hubBurstKept = rounded;
      this.droppedAlMireds = null;
      this.applyBrightness(rounded);
      return;
    }

    this.hubBurstValues.push(rounded);
    const kept = hubBurstChoice(this.hubBurstBase, this.hubBurstValues);
    this.log.info(
      `[${this.config.name}] Brightness=${rounded} came ${gap} ms after the last one - ` +
        `part of a burst from ${this.hubBurstBase}, keeping ${kept}`,
    );
    if (kept !== this.hubBurstKept) {
      this.hubBurstKept = kept;
      this.applyBrightness(kept);
    }

    if (this.hubBurstTimer) {
      clearTimeout(this.hubBurstTimer);
    }
    this.hubBurstTimer = setTimeout(() => {
      this.hubBurstTimer = undefined;
      this.emit('brightnessSettled', this.hubBurstKept);
    }, HUB_BURST_END_MS);
  }

  /**
   * Records the lit level (0 when off) as it was before a new gesture's
   * first write. Returns the time since the previous On or Brightness write.
   */
  private noteLevelWrite(): number {
    const now = Date.now();
    const gap = now - this.lastLevelWriteAt;
    if (gap >= HUB_BURST_GAP_MS) {
      this.levelBeforeWrites = this.state.isOn ? this.state.brightness : 0;
    }
    this.lastLevelWriteAt = now;
    return gap;
  }

  /**
   * The owner's rule for a power-on, or a return to Normal Light, that
   * HomeKit sent no brightness with - a tap on the light, the Effects
   * accessory's Active, the "Normal Light" input: full brightness. Without
   * it the lamp came back at whatever was cached, and after a drag to 0 that
   * was 0 - on 2026-10-12 17:41:48 Active=1 sent {"state":"ON",
   * "brightness":0}, Govee set 1%, and every later power-on followed it
   * there. A Brightness written in the same gesture (Siri's "30%", a scene,
   * a drag on an off light) still wins: it arrives within HUB_BURST_GAP_MS
   * ahead of the On, or after it through the coalescing window.
   */
  private fullBrightnessUnlessGiven(): void {
    if (Date.now() - this.lastBrightnessWriteAt >= HUB_BURST_GAP_MS) {
      this.state.brightness = 100;
    }
  }

  /**
   * Called once HomeKit has been told the value a hub burst kept, when that
   * value was already the one HAP held - so no Adaptive Lighting temperature
   * follows on its own (HAP recomputes only when Brightness changes), while
   * the one it computed for that value arrived inside the burst and was
   * dropped. Applies that one.
   */
  applyDroppedAdaptiveLighting(): void {
    const mireds = this.droppedAlMireds;
    this.droppedAlMireds = null;
    if (mireds !== null) {
      this.setColorTemperature(mireds, true);
    }
  }

  private applyBrightness(rounded: number): void {
    this.log.debug(
      `[${this.config.name}] setBrightness(${rounded}) - was=${this.state.brightness}, ` +
        `isOn=${this.state.isOn}, mode=${this.state.mode}`,
    );
    this.markLocalChange();
    if (this.brightnessBeforeBurst === null) {
      this.brightnessBeforeBurst = this.state.brightness;
    }
    // The cache moves immediately even though the command is deferred, so
    // onGet and anything else reading state see the slider's real position
    // at once; only what goes on the wire is coalesced.
    this.state.brightness = rounded;

    if (!this.state.isOn) {
      // Nothing to send - the value is just remembered for the next power-on.
      this.brightnessBeforeBurst = null;
      return;
    }

    this.queueAppearance({ brightness: true });
  }

  setColorTemperature(mireds: number, fromAdaptiveLighting = false): void {
    this.log.debug(
      `[${this.config.name}] setColorTemperature(${Math.round(mireds)}) - isOn=${this.state.isOn}, ` +
        `mode=${this.state.mode}, fromAdaptiveLighting=${fromAdaptiveLighting}`,
    );
    if (fromAdaptiveLighting && this.hubBurstTimer) {
      // HAP answers every Brightness change with a temperature of its own,
      // including the values of a hub burst that were passed over - in
      // homebridge-yeelight-wifi the last of them (3%) left the lamp at
      // 4950 K under a kept 100%. The temperature for the kept value follows
      // once HomeKit is told it, or comes from applyDroppedAdaptiveLighting.
      this.log.debug(`[${this.config.name}] Dropping an Adaptive Lighting temperature inside a brightness burst`);
      this.droppedAlMireds = Math.round(mireds);
      return;
    }
    this.state.mireds = Math.round(mireds);
    if (!this.state.isOn) {
      return;
    }

    if (!fromAdaptiveLighting) {
      // A deliberate write - Home's temperature slider, a scene with a
      // stored color temperature, Siri. Applies unconditionally, pulling
      // the lamp out of an active effect if one is running; only Adaptive
      // Lighting's automatic background writes get the mode checks below.
      this.markLocalChange();
      this.resetToNormalLight();
      this.queueAppearance({ colorTemp: true });
      this.emit('change', this.getState());
      return;
    }

    if (this.state.mode !== 'adaptive') {
      if (Date.now() - this.lastAlConfiguredAt < AL_ACTIVATION_WINDOW_MS) {
        // This controller write is the synchronous follow-up of an Adaptive
        // Lighting transition just (re)written by iOS (see
        // noteAdaptiveLightingConfigured): a scene/automation deliberately
        // switched this lamp back to Adaptive Lighting. Exit the effect or
        // color mode for it instead of suppressing the write like a
        // background nudge.
        this.log.debug(
          `[${this.config.name}] Adaptive Lighting freshly (re)configured - leaving ${this.state.mode} mode for it`,
        );
        this.markLocalChange();
        this.resetToNormalLight();
        this.publishColorTemp(this.state.mireds, this.state.brightness);
        this.emit('change', this.getState());
      } else {
        this.log.debug(
          `[${this.config.name}] Ignoring background Adaptive Lighting write while in ${this.state.mode} mode`,
        );
      }
      return;
    }

    // Background nudge while already in plain adaptive mode: publish
    // deferred (see AL_PUBLISH_DELAY_MS), re-checking the state right
    // before sending so a nudge scheduled while the light looked on gets
    // dropped once a physical "off" report (or an effect/alert activation)
    // lands in the meantime. Also sent without a brightness field - the
    // nudge doesn't change brightness, and including it would make gv2mqtt
    // issue a second, pointless Govee API call every tick.
    if (this.alPublishTimer) {
      clearTimeout(this.alPublishTimer);
    }
    this.cancelAlStateCheck();
    this.alPublishTimer = setTimeout(() => {
      this.alPublishTimer = undefined;
      if (!this.state.isOn || this.state.mode !== 'adaptive') {
        this.log.debug(
          `[${this.config.name}] Dropping deferred Adaptive Lighting nudge - ` +
            `isOn=${this.state.isOn}, mode=${this.state.mode}`,
        );
        return;
      }
      if (
        this.lastSentMireds >= 0 &&
        Math.abs(this.state.mireds - this.lastSentMireds) < AL_MIN_NUDGE_DELTA_MIREDS
      ) {
        // Imperceptible drift since the last color_temp we actually sent;
        // skip the command entirely. The fewer commands sit in Govee's
        // cloud pipeline, the fewer chances a physical button press has
        // to race one of them.
        this.log.debug(
          `[${this.config.name}] Skipping Adaptive Lighting nudge - ` +
            `${this.state.mireds} mireds is within ${AL_MIN_NUDGE_DELTA_MIREDS} of last-sent ${this.lastSentMireds}`,
        );
        return;
      }
      this.askThenNudge(this.state.mireds);
    }, AL_PUBLISH_DELAY_MS);
    this.emit('change', this.getState());
  }

  /**
   * Asks gv2mqtt for the lamp's state and sends the nudge only once the
   * answer shows it still lit (settleAlStateCheck). A press of the lamp's
   * own button reaches nobody: gv2mqtt has neither IoT nor LAN for these
   * lamps, so it learns their state only by polling Govee's Platform API -
   * every 15 minutes and 5 s after each command. Until then `isOn` stays
   * true, and a color temperature wakes a lamp that is off. Measured
   * 2026-10-14 on the Table Lamp (H1741): switched on at its button,
   * seen on by the 09:20:42 poll, then switched off at the button and lit
   * again by the nudges at 09:21:08, 09:26:08, 09:30:08 and 09:36:08, with
   * no "off" ever reported in between.
   */
  private askThenNudge(mireds: number): void {
    const timer = setTimeout(() => {
      this.alStateCheck = null;
      this.log.warn(
        `[${this.config.name}] No state from Govee within ${AL_STATE_CHECK_TIMEOUT_MS / 1000}s ` +
          '(the read failed or Govee reports the lamp offline); Adaptive Lighting nudge not sent',
      );
    }, AL_STATE_CHECK_TIMEOUT_MS);
    this.alStateCheck = { timer, mireds };
    this.client.publish(this.config.requestStateTopic, 'PRESS');
  }

  /**
   * Called after every state report. Any report that arrives after the
   * request answers it: gv2mqtt publishes state only from a Platform API
   * poll, so whatever comes is at least as fresh as the question. The
   * report carries the lamp's old temperature, which applyReportedState has
   * just taken; the nudge puts the new one back.
   */
  private settleAlStateCheck(): void {
    const check = this.alStateCheck;
    if (!check) {
      return;
    }
    this.cancelAlStateCheck();
    if (!this.state.isOn || this.state.mode !== 'adaptive') {
      this.log.info(
        `[${this.config.name}] Govee reports the lamp ${this.state.isOn ? `in ${this.state.mode} mode` : 'off'}; ` +
          'Adaptive Lighting nudge not sent',
      );
      this.emit('change', this.getState()); // the report's own push, held back by the caller
      return;
    }
    this.state.mireds = check.mireds;
    this.markLocalChange();
    this.publishColorTemp(check.mireds);
    this.emit('change', this.getState());
  }

  private cancelAlStateCheck(): void {
    if (this.alStateCheck) {
      clearTimeout(this.alStateCheck.timer);
      this.alStateCheck = null;
    }
  }

  setHue(hue: number): void {
    this.log.debug(`[${this.config.name}] setHue(${hue})`);
    this.queueHueSat({ hue });
  }

  setSaturation(saturation: number): void {
    this.log.debug(`[${this.config.name}] setSaturation(${saturation})`);
    this.queueHueSat({ saturation });
  }

  /**
   * Home sends Hue and Saturation as two separate writes, and streams both
   * while the color wheel is being dragged. The values are resolved into
   * `state` at once (so onGet is right) and the command rides the shared
   * coalescing window with any brightness change from the same gesture.
   */
  private queueHueSat(partial: { hue?: number; saturation?: number }): void {
    this.pendingHueSat = { ...this.pendingHueSat, ...partial };
    this.resolveHueSat();
    this.queueAppearance({ colorWheel: true });
  }

  /**
   * Folds a pending hue/saturation pair into `state` and decides what the
   * light is now in - a true color, or a "white" the color wheel expresses
   * as a low-saturation color. Publishes nothing; flushAppearance does that.
   */
  private resolveHueSat(): void {
    if (!this.pendingHueSat) {
      return;
    }
    const hue = this.pendingHueSat.hue ?? this.state.hue;
    const saturation = this.pendingHueSat.saturation ?? this.state.saturation;
    this.pendingHueSat = null;

    this.markLocalChange();
    this.state.hue = hue;
    this.state.saturation = saturation;

    // Taken straight from the characteristic rather than round-tripped
    // through RGB: the old `(max - min) / max` was the same number, but
    // computed from 0-255 values that had been scaled by brightness, so at
    // a low brightness rounding could shift it across the threshold and
    // flip the white/color decision for the same color.
    if (saturation / 100 < this.config.colorSaturationThreshold) {
      // Home's color wheel was used to pick a "white", so it goes to the
      // device as a color temperature instead of RGB.
      const { r, g, b } = hueSatToRgb(hue, saturation, 100);
      void g;
      const ratio = r > 0 ? b / r : 0.5;
      const mireds = Math.round(
        Math.max(this.config.minMireds, Math.min(this.config.maxMireds, 500 - ratio * 390)),
      );
      this.state.mireds = mireds;
      // A color-wheel write is always deliberate (user or a scene with a
      // stored color) - it exits an active effect, same as a deliberate
      // color-temperature write. Done whether or not the light is on, so
      // that picking a white on an off lamp also cancels a color picked on
      // it a moment earlier (resetToNormalLight clears colorChosenWhileOff).
      this.resetToNormalLight();
    } else {
      // The mode is recorded whether or not the light is on: picking a color
      // on a light that's off is still a color choice, and Home sends
      // Hue/Saturation *before* the On write, so setOn has to be able to see
      // that a color was just asked for. Only the command is withheld -
      // touching the color wheel must not wake a lamp the user left off.
      this.state.mode = 'rgb';
      this.state.effectIndex = 1;
      this.lastColorCommandAt = Date.now();
      if (!this.state.isOn) {
        this.colorChosenWhileOff = true;
      }
    }
    this.emit('change', this.getState());
  }

  setEffectIndex(index: number): void {
    const name = index <= 1 ? NORMAL_LIGHT : this.nameForIdentifier(index);
    this.log.debug(`[${this.config.name}] setEffectIndex(${index}) -> "${name}"`);
    this.markLocalChange();
    this.discardPendingAppearance();
    // HomeKit doesn't guarantee whether Active or ActiveIdentifier arrives
    // first when an automation turns the light on with an effect selected.
    // Marking isOn true here (regardless of branch) means that whichever of
    // setOn/setEffectIndex fires second sees the light as already on: if
    // it's setOn(true), its "already on" no-op guard kicks in instead of
    // resetting back to Normal Light.
    this.state.isOn = true;
    if (index <= 1 || !name) {
      this.resetToNormalLight();
      this.fullBrightnessUnlessGiven();
      this.publishColorTemp(this.state.mireds, this.state.brightness);
    } else {
      this.state.effectIndex = index;
      this.state.mode = 'effect';
      this.publishEffect(name);
    }
    this.emit('change', this.getState());
  }

  /**
   * Forces the light to a fixed alert color, first snapshotting whatever it
   * was doing (including an active effect) so restoreSnapshot() can put it
   * back exactly. Meant to be driven by AlertAccessory's Switch - see
   * README's door-sensor example. Always sent as a true RGB color (not run
   * through the white/color-temperature heuristic used for Home's color
   * wheel), since an alert color is a deliberate, explicit choice.
   */
  triggerAlert(hue: number, saturation: number, brightness: number): void {
    this.snapshot = this.captureSnapshot();
    this.log.debug(`[${this.config.name}] Captured snapshot before alert: ${JSON.stringify(this.snapshot)}`);

    this.markLocalChange();
    this.discardPendingAppearance();
    this.state.isOn = true;
    this.state.mode = 'rgb';
    this.state.hue = hue;
    this.state.saturation = saturation;
    this.state.brightness = brightness;
    this.state.alertActive = true;

    this.publishRgb(hueSatToRgb(hue, saturation, 100), brightness);
    this.emit('change', this.getState());
  }

  private captureSnapshot(): StateSnapshot {
    const { isOn, mode, mireds, hue, saturation, brightness, effectIndex } = this.state;
    return { isOn, mode, mireds, hue, saturation, brightness, effectIndex };
  }

  /** Reverses triggerAlert(), reapplying whatever was captured - including a specific effect. */
  restoreSnapshot(): void {
    const snap = this.snapshot;
    this.snapshot = null;
    this.state.alertActive = false;

    if (!snap) {
      this.log.warn(`[${this.config.name}] restoreSnapshot() called with no prior snapshot; leaving state as-is.`);
      this.emit('change', this.getState());
      return;
    }

    this.markLocalChange();
    this.discardPendingAppearance();
    Object.assign(this.state, snap);

    if (!snap.isOn) {
      this.publishPowerOff();
    } else if (snap.mode === 'effect') {
      this.publishEffect(this.nameForIdentifier(snap.effectIndex) ?? NORMAL_LIGHT);
    } else if (snap.mode === 'rgb') {
      this.publishRgb(hueSatToRgb(snap.hue, snap.saturation, 100), snap.brightness);
    } else {
      this.publishColorTemp(snap.mireds, snap.brightness);
    }

    this.log.debug(`[${this.config.name}] Restored snapshot: ${JSON.stringify(snap)}`);
    this.emit('change', this.getState());
  }
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface GoveeDevice {
  on(event: 'change', listener: (state: GoveeDeviceState) => void): this;
  emit(event: 'change', state: GoveeDeviceState): boolean;
  /** A hub burst is over; HomeKit must be told the brightness it kept. */
  on(event: 'brightnessSettled', listener: (kept: number) => void): this;
  emit(event: 'brightnessSettled', kept: number): boolean;
}
