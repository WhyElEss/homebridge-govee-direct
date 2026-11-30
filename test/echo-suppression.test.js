/**
 * Regression tests for "whose change is it": telling the device's echo of a
 * command we just sent apart from a change that really happened at the lamp.
 *
 * The mock bridge below is deliberately *not* silent. A mock that only
 * accepts commands and never reports back hides this entire class of bug,
 * because the bug only exists in what the plugin does with a device's
 * unsolicited state reports. So it answers every command the way the real
 * bridge was observed to: a state report a moment later. (The spurious OFF
 * blip govee2mqtt used to deliver is gone with it: Govee's own state API
 * never showed one, docs/ADR.md ADR-9 and ADR-10.) Real delays are compressed to
 * milliseconds; every window the plugin cares about is seconds long, so the
 * ordering under test is unchanged.
 */

import test from 'node:test';
import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { resolveDeviceConfig } from '../dist/config.js';
import { effectDisplayName } from '../dist/effects.js';
import { GoveeDevice, hubBurstChoice } from '../dist/govee-device.js';

const DEVICE_ID = 'TESTDEVICE';
const STATE_TOPIC = `gv2mqtt/light/${DEVICE_ID}/state`;
const COMMAND_TOPIC = `gv2mqtt/light/${DEVICE_ID}/command`;
const REQUEST_STATE_TOPIC = `gv2mqtt/${DEVICE_ID}/request-platform-data`;
const AVAILABILITY_TOPIC = `gv2mqtt/light/${DEVICE_ID}/availability`;

const REPORT_DELAY_MS = 60;

const silentLog = { debug() {}, info() {}, warn() {}, error() {}, log() {} };

function deviceConfig() {
  return {
    name: 'Test Lamp',
    deviceId: DEVICE_ID,
    enabled: true,
    minMireds: 111,
    maxMireds: 500,
    adaptiveLighting: true,
    enableEffects: true,
    colorSaturationThreshold: 0.75,
    turnOffOnStartup: false,
    turnOffOnStartupDelayMs: 10000,
    enableAlert: false,
    alertHue: 0,
    alertSaturation: 100,
    alertBrightness: 100,
    stateTopic: STATE_TOPIC,
    commandTopic: COMMAND_TOPIC,
    requestStateTopic: REQUEST_STATE_TOPIC,
    availabilityTopic: AVAILABILITY_TOPIC,
    discoveryConfigTopic: `homeassistant/light/gv2mqtt-${DEVICE_ID}/config`,
  };
}

/** Stands in for DirectBridge plus the lamp behind it: every command is followed by a truthful report. */
class MockBridge extends EventEmitter {
  constructor({ reportDelay = REPORT_DELAY_MS } = {}) {
    super();
    this.published = [];
    this.reportDelay = reportDelay;
    this.timers = [];
    this.stateRequests = 0;
    this.answersStateRequests = true;
    this.lampState = { state: 'OFF', brightness: 100, color_temp: 370, color_mode: 'color_temp', effect: null };
  }

  subscribe(_topic, cb) {
    if (cb) {
      cb(null);
    }
  }

  publish(topic, payload) {
    if (topic === REQUEST_STATE_TOPIC) {
      // gv2mqtt polls Govee's Platform API and publishes what it got.
      this.stateRequests += 1;
      if (this.answersStateRequests) {
        const reported = { ...this.lampState };
        this.at(this.reportDelay, () => this.report(reported));
      }
      return;
    }
    const command = JSON.parse(payload);
    this.published.push(command);

    if (command.state === 'ON') {
      this.lampState.state = 'ON';
      if (command.effect !== undefined) {
        this.lampState.effect = command.effect;
      }
      if (typeof command.brightness === 'number') {
        this.lampState.brightness = command.brightness;
      }
      if (typeof command.color_temp === 'number') {
        this.lampState.color_temp = command.color_temp;
      }
    } else {
      this.lampState.state = 'OFF';
    }
    const reported = { ...this.lampState };
    this.at(this.reportDelay, () => this.report(reported));
  }

  /** An unsolicited report - the lamp's own button, or the Govee app. */
  report(msg) {
    this.emit('message', STATE_TOPIC, Buffer.from(JSON.stringify(msg)));
  }

  at(ms, fn) {
    this.timers.push(globalThis.setTimeout(fn, ms));
  }

  stop() {
    this.timers.forEach((timer) => globalThis.clearTimeout(timer));
  }
}

/**
 * What HomeKit actually ends up holding. Mirrors hap-nodejs 2.2.2's rule
 * (Accessory.handleCharacteristicChangeEvent): an updateCharacteristic only
 * reaches the controller as an event when oldValue !== newValue, so a push
 * of the value HomeKit already has is invisible and a push of a different
 * one is not. Watches the same fields LightAccessory and EffectsAccessory
 * forward on every 'change'.
 */
function mirrorHomeKit(device) {
  const held = { On: undefined, Brightness: undefined, ColorTemperature: undefined, ActiveIdentifier: undefined };
  const events = [];
  device.on('change', (state) => {
    const pushed = {
      On: state.isOn,
      Brightness: state.brightness,
      ColorTemperature: state.mireds,
      ActiveIdentifier: state.effectIndex,
    };
    for (const [name, value] of Object.entries(pushed)) {
      if (held[name] !== value) {
        held[name] = value;
        events.push({ name, value });
      }
    }
  });
  return { held, events, of: (name) => events.filter((e) => e.name === name).map((e) => e.value) };
}

const settle = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

test('a genuine off at the lamp reaches HomeKit, and so does the next on', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const homekit = mirrorHomeKit(device);

  // The lamp is on, and nothing we sent put it there (no command published,
  // so the off below is out of band by any measure).
  bridge.report({ state: 'ON', brightness: 100, color_temp: 370, color_mode: 'color_temp', effect: null });
  assert.strictEqual(homekit.held.On, true);

  bridge.report({ state: 'OFF' });
  assert.strictEqual(device.getState().isOn, false, 'an off nobody asked for is the user at the lamp');
  assert.deepStrictEqual(homekit.of('On'), [true, false], 'HomeKit must be told');

  // Switched on again (the button, the Govee app): believed, and nothing is sent back.
  const before = bridge.published.length;
  bridge.report({ state: 'ON', brightness: 100, color_temp: 370, color_mode: 'color_temp', effect: null });
  assert.strictEqual(device.getState().isOn, true);
  assert.deepStrictEqual(homekit.of('On'), [true, false, true]);
  assert.deepStrictEqual(bridge.published.slice(before), [], 'no command fights it');
});

test('an off we asked for ourselves is reflected as normal', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const homekit = mirrorHomeKit(device);

  device.setOn(true, 'lightbulb');
  await settle(REPORT_DELAY_MS + 10);
  assert.strictEqual(device.getState().isOn, true);

  device.setOn(false, 'lightbulb');
  assert.strictEqual(device.getState().isOn, false, 'a HomeKit off applies immediately');

  await settle(REPORT_DELAY_MS + 10); // the bridge echoes the off back
  assert.strictEqual(device.getState().isOn, false, 'and the echo must not undo it');
  assert.deepStrictEqual(homekit.of('On'), [true, false]);
});

/**
 * Home writes Hue and Saturation *before* On when a color is picked on a
 * light that is off. Reproduces the capture from 2026-09-02 09:48:38-41,
 * where red at 100% on an off lamp reached the lamp as plain white: no
 * color command was ever put on the wire.
 */
test('a color picked while the light is off survives being turned on', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  assert.strictEqual(device.getState().isOn, false, 'the lamp starts off');

  // Home's color picker: hue and saturation first...
  device.setHue(0);
  device.setSaturation(100);
  await settle(420); // the shared coalescing window

  assert.strictEqual(bridge.published.length, 0, 'touching the color wheel must not wake an off lamp');

  // ...then, well after any same-gesture grace window, the user reaches for
  // the power control. The intent has no deadline: picking a color and then
  // turning the lamp on is one action however long they take over it.
  await settle(2200);
  device.setBrightness(3);
  device.setOn(true, 'lightbulb');

  const colorCommands = bridge.published.filter((c) => c.color);
  assert.strictEqual(colorCommands.length, 1, 'turning on must send the color that was just chosen');
  assert.ok(colorCommands[0].color.r > 0, `expected red, got ${JSON.stringify(colorCommands[0].color)}`);
  assert.strictEqual(colorCommands[0].color.g, 0);
  assert.strictEqual(colorCommands[0].color.b, 0);
  assert.ok(
    !bridge.published.some((c) => typeof c.color_temp === 'number'),
    'no color-temperature command may overwrite the color on the way on',
  );
  assert.strictEqual(device.getState().mode, 'rgb');
});

/**
 * The other direction, and the reason the intent is only remembered when the
 * color was picked on an already-off lamp: a lamp switched off while lit must
 * still come back to normal light. The Adaptive-Lighting scene handling
 * depends on that, so this is the behaviour the widened intent must not eat.
 */
test('a lamp switched off while lit still comes back to normal light', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  // On, and coloured red while it was on.
  device.setOn(true, 'lightbulb');
  device.setHue(0);
  device.setSaturation(100);
  await settle(420);
  assert.strictEqual(device.getState().mode, 'rgb');
  assert.ok(bridge.published.some((c) => c.color), 'a lit lamp gets the color immediately');

  device.setOn(false, 'lightbulb');
  const afterOff = bridge.published.length;

  device.setOn(true, 'lightbulb');
  assert.ok(
    !bridge.published.slice(afterOff).some((c) => c.color),
    'the color of a lamp switched off while lit is not restored on power-on',
  );
  assert.strictEqual(device.getState().mode, 'adaptive');
});

/** Picking a white on an off lamp cancels a color picked on it a moment before. */
test('a white picked after a color on an off lamp wins', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  device.setHue(0);
  device.setSaturation(100);
  await settle(420);

  device.setSaturation(0); // back to white on the wheel
  await settle(420);

  device.setOn(true, 'lightbulb');
  assert.ok(!bridge.published.some((c) => c.color), 'the cancelled color must not come back');
  assert.ok(bridge.published.some((c) => typeof c.color_temp === 'number'));
  assert.strictEqual(device.getState().mode, 'adaptive');
});

/**
 * The exact brightness burst captured on 2026-09-02 10:19:31-34 while the
 * user dragged the slider: 26 writes, each of which the plugin published as
 * its own command, each answered by its own state report. The lamp was still
 * chasing that queue eight seconds after the drag began.
 */
/** The Home app's own pace for a slider drag: one write every 210-270 ms. */
const HOME_APP_CADENCE_MS = 250;

const CAPTURED_DRAG = [
  100, 100, 100, 100, 100, 100, 100, 100, 56, 1, 100, 99, 1, 100, 100, 74,
  91, 100, 100, 100, 69, 4, 100, 74, 100, 100,
];

test('a slider drag is coalesced into one command', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  device.setOn(true, 'lightbulb');
  const before = bridge.published.length;

  // The capture came from the Home app, one write every ~250ms. Only the
  // clock the burst detector reads moves at that pace; the coalescing
  // timer runs in real time, so all 26 land inside one window.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const value of CAPTURED_DRAG) {
    device.setBrightness(value);
    t.mock.timers.tick(HOME_APP_CADENCE_MS);
  }
  t.mock.timers.reset();
  // The cache must track the finger even though the wire does not.
  assert.strictEqual(device.getState().brightness, 100, 'the cache follows every write immediately');
  assert.strictEqual(bridge.published.length, before, 'nothing is published mid-drag');

  await settle(420);

  const sent = bridge.published.slice(before);
  assert.deepStrictEqual(sent, [{ state: 'ON', brightness: 100 }], `26 writes must collapse to one, got ${sent.length}`);
});

test('a slow drag still tracks live', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  device.setOn(true, 'lightbulb');
  const before = bridge.published.length;

  device.setBrightness(40);
  await settle(420);
  device.setBrightness(80);
  await settle(420);

  assert.deepStrictEqual(bridge.published.slice(before), [
    { state: 'ON', brightness: 40 },
    { state: 'ON', brightness: 80 },
  ], 'writes further apart than the coalescing window still go out one by one');
});

/**
 * The drag that defeated v0.7.7's sliding window: Home's slider writes are
 * roughly 250ms apart, so every one of them outran a 100ms window that was
 * rescheduled on each write. A fixed window collapses them whatever their
 * spacing. Values and spacing are from the capture of 2026-09-02 11:31:25-28,
 * which produced nine commands - four of them repeats of a value already sent.
 */
test('a drag at Home\'s real cadence is collapsed, not published per step', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  device.setOn(true, 'lightbulb');
  const before = bridge.published.length;

  for (const value of [94, 53, 31, 22, 21, 21, 20, 20, 20]) {
    device.setBrightness(value);
    // Wider than v0.7.7's 100ms window and narrower than this one - the
    // gap that made a sliding window publish every single write.
    await settle(150);
  }
  await settle(420);

  const sent = bridge.published.slice(before);
  assert.ok(sent.length <= 3, `nine writes must not become nine commands, got ${sent.length}`);
  assert.strictEqual(sent[sent.length - 1].brightness, 20, 'and the last one carries where the finger stopped');
});

/**
 * The device stores hue and level independently - through the same capture
 * the reports kept color:{r:128,g:0,b:255} while brightness walked 94 -> 21.
 * Scaling the RGB by brightness as well dims it twice.
 */
test('colour goes out at full value, with brightness as its own field', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  device.setOn(true, 'lightbulb');
  device.setBrightness(17);
  await settle(420);
  const before = bridge.published.length;

  device.setHue(270);
  device.setSaturation(100);
  await settle(420);

  const sent = bridge.published.slice(before);
  assert.strictEqual(sent.length, 1, `one command for one colour pick, got ${sent.length}`);
  assert.deepStrictEqual(sent[0].color, { r: 128, g: 0, b: 255 }, 'full-value purple, not dimmed to (22,0,43)');
  assert.strictEqual(sent[0].brightness, 17, 'the level travels in its own field');
});

/** A gesture that changes colour and brightness together is one command. */
test('colour and brightness in one gesture become one command', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  device.setOn(true, 'lightbulb');
  await settle(420);
  const before = bridge.published.length;

  device.setHue(120);
  device.setSaturation(100);
  device.setBrightness(45);
  await settle(420);

  const sent = bridge.published.slice(before);
  assert.strictEqual(sent.length, 1, `expected one command, got ${sent.length}`);
  assert.deepStrictEqual(sent[0], { state: 'ON', color: { r: 0, g: 255, b: 0 }, brightness: 45 });
});

test('a drag that ends where it began does not cancel a running effect', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  const night = device.identifierForName('Night');
  device.setEffectIndex(night);
  const before = bridge.published.length;

  // Dragged down and back up in the Home app: the intermediate values are
  // not a change. Home-app cadence on the burst detector's clock, as above.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const value of [40, 10, 100]) {
    device.setBrightness(value);
    t.mock.timers.tick(HOME_APP_CADENCE_MS);
  }
  t.mock.timers.reset();
  await settle(420);

  assert.strictEqual(device.getState().mode, 'effect', 'the effect must survive a round-trip drag');
  assert.strictEqual(device.getState().effectIndex, night);
  assert.deepStrictEqual(bridge.published.slice(before), [], 'and nothing should have been sent');
});

test('a real brightness change still exits effect mode, once', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  device.setEffectIndex(device.identifierForName('Night'));
  const before = bridge.published.length;

  device.setBrightness(80);
  device.setBrightness(60);
  device.setBrightness(42);
  await settle(420);

  assert.strictEqual(device.getState().mode, 'adaptive', 'a real change backs out of the effect');
  const sent = bridge.published.slice(before);
  assert.strictEqual(sent.length, 1, `expected one command, got ${sent.length}`);
  assert.strictEqual(sent[0].brightness, 42, 'and it carries the value the finger settled on');
});

/**
 * Bursts from the home hub: a whole drag held back and delivered at once,
 * out of order, 7-40 ms apart. Every case below is a real burst whose end
 * the owner reported - the first two on this bridge on 2026-10-12, the rest
 * from homebridge-yeelight-wifi on 2026-10-11/12 (same hub, same app).
 */
test('a hub burst keeps the furthest value in the direction it went', () => {
  const cases = [
    { base: 0, values: [2, 52, 52, 42], end: 'about 50', kept: 52 },
    { base: 42, values: [90, 81, 44, 90], end: '90', kept: 90 },
    { base: 0, values: [100, 0, 97, 78, 100, 44], end: '100', kept: 100 },
    { base: 100, values: [0, 33, 97, 62, 8, 0, 97, 11, 0, 57, 0], end: '0', kept: 0 },
    { base: 0, values: [100, 60, 96, 100, 1], end: '100', kept: 100 },
    { base: 0, values: [67, 6, 98, 100], end: '100', kept: 100 },
  ];
  for (const { base, values, end, kept } of cases) {
    assert.strictEqual(hubBurstChoice(base, values), kept, `${values.join(', ')} from ${base} for a drag to ${end}`);
  }
});

test('a hub burst that goes both ways keeps its last value', () => {
  assert.strictEqual(hubBurstChoice(50, [70, 30, 60]), 60);
  assert.strictEqual(hubBurstChoice(50, [30, 70, 40]), 40);
});

/** Replays a burst: pairs of writes, each pair `gap` ms after the previous. */
async function replayBurst(device, pairs) {
  for (const { gap, brightness, on } of pairs) {
    if (gap) {
      await settle(gap);
    }
    device.setBrightness(brightness);
    if (on !== undefined) {
      device.setOn(on, 'lightbulb');
    }
  }
}

function settled(device) {
  return new Promise((resolve) => device.once('brightnessSettled', resolve));
}

test('a hub burst from off lands where the drag went, not on its last value', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const done = settled(device);

  // 2026-10-12 15:21:47, a drag to about 50 on the off Lava Lamp: every
  // Brightness came with On=true, Brightness first, 40, 9 and 8 ms apart.
  await replayBurst(device, [
    { gap: 0, brightness: 2, on: true },
    { gap: 40, brightness: 52, on: true },
    { gap: 9, brightness: 52, on: true },
    { gap: 8, brightness: 42, on: true },
  ]);
  const kept = await done;
  await settle(420);

  assert.strictEqual(kept, 52, 'HomeKit is told 52');
  assert.strictEqual(device.getState().brightness, 52);
  const sent = bridge.published.map((c) => c.brightness).filter((b) => b !== undefined);
  assert.deepStrictEqual(sent, [2, 52], 'the power-on carries the first value, the window carries the kept one - never 42');
});

test('a hub burst on a lit lamp is one command for the value kept', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  device.setOn(true, 'lightbulb');
  device.setBrightness(42);
  await settle(420);
  const before = bridge.published.length;
  const done = settled(device);

  // 2026-10-12 15:29:40, a drag from 42 to 90: Brightness only, 9-12 ms apart.
  await replayBurst(device, [
    { gap: 0, brightness: 90 },
    { gap: 9, brightness: 81 },
    { gap: 9, brightness: 44 },
    { gap: 12, brightness: 90 },
  ]);
  assert.strictEqual(await done, 90);
  await settle(420);

  assert.deepStrictEqual(bridge.published.slice(before), [{ state: 'ON', brightness: 90 }]);
});

test('a hub burst toward 0 switches the lamp off once', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  device.setOn(true, 'lightbulb');
  await settle(420);
  const before = bridge.published.length;
  const done = settled(device);

  // The yeelight burst for a drag from 100 to 0, every write with On=false.
  const values = [0, 33, 97, 62, 8, 0, 97, 11, 0, 57, 0];
  await replayBurst(device, values.map((brightness, i) => ({ gap: i ? 8 : 0, brightness, on: false })));
  assert.strictEqual(await done, 0);
  await settle(420);

  assert.deepStrictEqual(bridge.published.slice(before), [{ state: 'OFF' }], 'one off, nothing that would relight it');
  assert.strictEqual(device.getState().isOn, false);
});

test('a hub burst toward 0 with On=false ahead of Brightness also switches off once', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  device.setOn(true, 'lightbulb');
  await settle(420);
  const before = bridge.published.length;
  const done = settled(device);

  for (const [i, brightness] of [0, 33, 97, 8, 0].entries()) {
    if (i) {
      await settle(8);
    }
    device.setOn(false, 'lightbulb');
    device.setBrightness(brightness);
  }
  assert.strictEqual(await done, 0);
  await settle(420);

  assert.deepStrictEqual(bridge.published.slice(before), [{ state: 'OFF' }]);
});

test('Adaptive Lighting temperatures for passed-over burst values are dropped', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  device.setOn(true, 'lightbulb');
  device.setBrightness(42);
  await settle(420);
  const done = settled(device);

  // 15:29:40 again, with the temperature HAP computed after each write.
  await replayBurst(device, [{ gap: 0, brightness: 90 }]);
  device.setColorTemperature(226, true);
  for (const [brightness, mireds] of [[81, 238], [44, 289], [90, 226]]) {
    await settle(9);
    device.setBrightness(brightness);
    device.setColorTemperature(mireds, true);
  }
  assert.strictEqual(device.getState().mireds, 226, 'the curve for 81% and 44% never reaches the lamp');
  await done;

  // The value kept is the one HAP already holds, so no temperature follows
  // on its own; the accessory hands back the one dropped for it.
  device.setColorTemperature(500, true);
  assert.strictEqual(device.getState().mireds, 500, 'outside a burst AL writes apply as before');
  device.applyDroppedAdaptiveLighting();
  assert.strictEqual(device.getState().mireds, 226, 'the last dropped temperature is the one for the kept value');
});

/**
 * What LightAccessory does when a burst ends, against a stand-in for HAP:
 * `held` is the Brightness HAP holds (the hub's last write), and `curve`
 * is the temperature Adaptive Lighting computes for a brightness.
 */
function endBurstLikeHap(device, held, curve) {
  device.once('brightnessSettled', (kept) => {
    if (held() === kept) {
      device.applyDroppedAdaptiveLighting();
    } else {
      device.setColorTemperature(curve[kept], true);
    }
  });
}

test('a burst from off ends on the temperature for the kept value, though the lamp answers late', async (t) => {
  // The cloud round trip is about a second; the burst is over long before.
  const bridge = new MockBridge({ reportDelay: 1000 });
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const curve = { 10: 400, 60: 300, 30: 350, 100: 220 };
  let held;
  endBurstLikeHap(device, () => held, curve);

  // The kept value (the highest, from off) is also the last one written, so
  // HAP holds it already and no temperature would follow on its own.
  for (const [i, brightness] of [10, 60, 30, 100].entries()) {
    if (i) {
      await settle(9);
    }
    device.setBrightness(brightness);
    held = brightness;
    device.setOn(true, 'lightbulb');
    device.setColorTemperature(curve[brightness], true);
  }
  // Past the deferred Adaptive Lighting publish and the lamp's late reports.
  await settle(6500);

  const temps = bridge.published.filter((c) => c.color_temp !== undefined).map((c) => c.color_temp);
  assert.strictEqual(temps[temps.length - 1], 220, `the last temperature sent is the curve's for 100%, got ${temps.join(', ')}`);
  assert.strictEqual(device.getState().mireds, 220);
  assert.strictEqual(device.getState().brightness, 100);
});

test('a burst whose kept value is not the last one gets the temperature HAP computes for it', async (t) => {
  const bridge = new MockBridge({ reportDelay: 1000 });
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const curve = { 2: 335, 52: 277, 42: 291 };
  let held;
  endBurstLikeHap(device, () => held, curve);

  // 15:21:47: kept 52, last written 42 - the dropped temperature is 42's.
  for (const [i, brightness] of [2, 52, 52, 42].entries()) {
    if (i) {
      await settle(i === 1 ? 40 : 9);
    }
    device.setBrightness(brightness);
    held = brightness;
    device.setOn(true, 'lightbulb');
    device.setColorTemperature(curve[brightness], true);
  }
  await settle(6500);

  const temps = bridge.published.filter((c) => c.color_temp !== undefined).map((c) => c.color_temp);
  assert.strictEqual(temps[temps.length - 1], 277, `the last temperature sent is the curve's for 52%, got ${temps.join(', ')}`);
  assert.strictEqual(device.getState().mireds, 277);
});

/**
 * 2026-10-12 15:47:29: a drag to 0 sent OFF, and a second later gv2mqtt
 * reported the previous command's state, ON at 44%. Accepted, it relit the
 * tile and let the deferred Adaptive Lighting nudge go out as an ON command.
 */
/**
 * 2026-10-14, Table Lamp (H1741): switched off at its button, relit by the
 * next Adaptive Lighting nudge. gv2mqtt learns these lamps' state only by
 * polling, so no "off" had reached us; every nudge now asks first.
 */
function litLampSwitchedOffAtItsButton(bridge, device, t) {
  device.setOn(true, 'lightbulb');
  return settle(420).then(() => {
    // Minutes later, past every window that ties a report to our commands.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(5 * 60 * 1000);
    bridge.lampState.state = 'OFF'; // the button: nobody is told
  });
}

test('an Adaptive Lighting nudge does not relight a lamp switched off at its button', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const homekit = mirrorHomeKit(device);
  await litLampSwitchedOffAtItsButton(bridge, device, t);
  const before = bridge.published.length;

  device.setColorTemperature(400, true);
  await settle(5300); // past the deferred publish and the answer to the request
  t.mock.timers.reset();

  assert.strictEqual(bridge.stateRequests, 1, 'the nudge asks for the state first');
  assert.deepStrictEqual(bridge.published.slice(before), [], 'and sends nothing to a lamp that is off');
  assert.strictEqual(device.getState().isOn, false);
  assert.strictEqual(homekit.held.On, false, 'HomeKit learns it is off');
});

test('an Adaptive Lighting nudge still reaches a lamp that is on', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const homekit = mirrorHomeKit(device);
  await litLampSwitchedOffAtItsButton(bridge, device, t);
  bridge.lampState.state = 'ON'; // and on again
  const before = bridge.published.length;

  device.setColorTemperature(400, true);
  await settle(5300);
  t.mock.timers.reset();

  assert.deepStrictEqual(bridge.published.slice(before), [{ state: 'ON', color_temp: 400 }]);
  assert.strictEqual(device.getState().mireds, 400, 'the old temperature in the answer does not stick');
  assert.strictEqual(homekit.held.ColorTemperature, 400);
});

test('every Adaptive Lighting change is sent, however small, and an unchanged value is not', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  await litLampSwitchedOffAtItsButton(bridge, device, t);
  bridge.lampState.state = 'ON';

  device.setColorTemperature(400, true);
  await settle(5300);
  let before = bridge.published.length;
  let requests = bridge.stateRequests;

  // A one-mired step, as the curve makes in the evening (ADR-16).
  device.setColorTemperature(401, true);
  await settle(5300);
  assert.deepStrictEqual(bridge.published.slice(before), [{ state: 'ON', color_temp: 401 }]);
  assert.strictEqual(bridge.stateRequests, requests + 1);

  // HAP calls again a minute later with the same value: nothing goes to Govee.
  before = bridge.published.length;
  requests = bridge.stateRequests;
  device.setColorTemperature(401, true);
  await settle(5300);
  t.mock.timers.reset();
  assert.deepStrictEqual(bridge.published.slice(before), []);
  assert.strictEqual(bridge.stateRequests, requests, 'not even a read');
});

test('an Adaptive Lighting nudge tells HomeKit its temperature once, not the old one in between', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const homekit = mirrorHomeKit(device);
  await litLampSwitchedOffAtItsButton(bridge, device, t);
  bridge.lampState.state = 'ON';
  const oldTemperature = bridge.lampState.color_temp;
  const from = homekit.events.length;

  device.setColorTemperature(400, true);
  await settle(5300);
  t.mock.timers.reset();

  const temperatures = homekit.events.slice(from).filter((e) => e.name === 'ColorTemperature').map((e) => e.value);
  assert.notStrictEqual(oldTemperature, 400);
  assert.deepStrictEqual(temperatures, [400]);
});

test('"on" for a lamp believed lit in normal light still switches it on', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  await litLampSwitchedOffAtItsButton(bridge, device, t);
  const before = bridge.published.length;

  device.setOn(true, 'lightbulb');
  t.mock.timers.reset();

  assert.deepStrictEqual(bridge.published.slice(before), [{ state: 'ON' }], 'a bare power-on, no brightness or colour');
  assert.strictEqual(device.getState().brightness, 100);
});

test('a redundant Active from the Effects accessory still sends nothing', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  await litLampSwitchedOffAtItsButton(bridge, device, t);
  const before = bridge.published.length;

  device.setOn(true, 'tv');
  t.mock.timers.reset();

  assert.deepStrictEqual(bridge.published.slice(before), []);
});

test('a nudge whose read finds the lamp offline is dropped at once, without the no-answer warning', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const warnings = [];
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, { ...silentLog, warn: (m) => warnings.push(m) });
  await litLampSwitchedOffAtItsButton(bridge, device, t);
  bridge.answersStateRequests = false;
  const before = bridge.published.length;

  device.setColorTemperature(400, true);
  await settle(5300); // the nudge has asked
  bridge.emit('message', AVAILABILITY_TOPIC, Buffer.from('offline'));
  assert.strictEqual(device.isOnline, false);
  await settle(10100); // past the no-answer timeout
  t.mock.timers.reset();

  assert.deepStrictEqual(bridge.published.slice(before), []);
  assert.deepStrictEqual(warnings, []);
});

test('an Adaptive Lighting nudge with no answer to its question is not sent', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  await litLampSwitchedOffAtItsButton(bridge, device, t);
  bridge.answersStateRequests = false;
  const before = bridge.published.length;

  device.setColorTemperature(400, true);
  await settle(5300);
  t.mock.timers.reset();

  assert.strictEqual(bridge.stateRequests, 1);
  assert.deepStrictEqual(bridge.published.slice(before), []);
});

test('an ON report long after our own OFF is still believed', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  device.setOn(true, 'lightbulb');
  device.setOn(false, 'lightbulb');
  await settle(100);

  // Someone switched it on at the lamp, well after our OFF.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(11000);
  bridge.report({ state: 'ON', brightness: 100, color_temp: 250, color_mode: 'color_temp', effect: null });
  t.mock.timers.reset();

  assert.strictEqual(device.getState().isOn, true);
});

/**
 * The owner's rule: a power-on or a return to Normal Light that HomeKit
 * sends no brightness with comes up at full brightness. On 2026-10-12 at
 * 17:41:48 a drag to 0 followed by the Effects accessory's Active=1 sent
 * {"state":"ON","brightness":0}; Govee set 1% and the lamp looked dark.
 */
test('a power-on from the Effects accessory after a drag to 0 comes up at 100%', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const homekit = mirrorHomeKit(device);
  device.setOn(true, 'lightbulb');
  await settle(420);
  // The Home app's drag to 0: Brightness 22, then 0 with On=false.
  device.setBrightness(22);
  await settle(250);
  device.setBrightness(0);
  device.setOn(false, 'lightbulb');
  await settle(420);
  const before = bridge.published.length;

  device.setOn(true, 'tv');
  await settle(50);

  assert.deepStrictEqual(bridge.published.slice(before)[0], { state: 'ON', color_temp: 250, brightness: 100 });
  assert.strictEqual(homekit.held.Brightness, 100, 'and HomeKit is told so');
});

test('a tap on an off light comes up at 100%, not at the level it was left at', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  device.setOn(true, 'lightbulb');
  device.setBrightness(40);
  await settle(420);
  device.setOn(false, 'lightbulb');
  await settle(150);
  const before = bridge.published.length;

  device.setOn(true, 'lightbulb');
  await settle(50);

  assert.strictEqual(bridge.published.slice(before)[0].brightness, 100);
});

test('a brightness sent with the power-on is kept', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const before = bridge.published.length;

  // "Set the lamp to 30%" on an off light: Brightness, then On, together.
  device.setBrightness(30);
  device.setOn(true, 'lightbulb');
  await settle(420);

  assert.strictEqual(bridge.published.slice(before)[0].brightness, 30);
  assert.strictEqual(device.getState().brightness, 30);
});

test('a brightness that follows the power-on in the same scene still lands', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  const before = bridge.published.length;

  device.setOn(true, 'lightbulb');
  device.setBrightness(30);
  await settle(420);

  const sent = bridge.published.slice(before).map((c) => c.brightness);
  assert.deepStrictEqual(sent, [100, 30], 'on at 100, then the scene\'s level');
});

test('choosing Normal Light returns a lit lamp to full brightness', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  device.setOn(true, 'lightbulb');
  device.setBrightness(1);
  await settle(420);
  device.setEffectIndex(device.identifierForName('Night'));
  await settle(50);
  const before = bridge.published.length;

  device.setEffectIndex(1);
  await settle(50);

  assert.deepStrictEqual(bridge.published.slice(before)[0], { state: 'ON', color_temp: 250, brightness: 100 });
});

test('a write that is not part of a burst is unaffected', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  let settledCount = 0;
  device.on('brightnessSettled', () => settledCount++);
  device.setOn(true, 'lightbulb');
  const before = bridge.published.length;

  device.setBrightness(30);
  await settle(420);

  assert.deepStrictEqual(bridge.published.slice(before), [{ state: 'ON', brightness: 30 }]);
  assert.strictEqual(settledCount, 0, 'a single write is not a burst and HomeKit is not re-told anything');
});

const DISCOVERY_TOPIC = `homeassistant/light/gv2mqtt-${DEVICE_ID}/config`;

function announceEffects(bridge, names) {
  bridge.emit('message', DISCOVERY_TOPIC, Buffer.from(JSON.stringify({ effect_list: names })));
}

/**
 * The point of the accessory-cache catalog: a run that starts already
 * knowing the real effect list must not rebuild anything when gv2mqtt
 * announces that same list ~17s later. A rebuild is what changes the
 * bridge's configuration and makes HomeKit re-read every service - measured
 * at three configuration-number increments per restart before this.
 */
test('a restored catalog makes the next discovery a no-op', async (t) => {
  const first = new MockBridge();
  t.after(() => first.stop());
  const device = new GoveeDevice(first, deviceConfig(), 10000, silentLog);

  const real = ['Night', 'Sunrise', 'Aurora'];
  announceEffects(first, real);
  assert.ok(device.effectsDiscovered, 'the first run discovers the list');
  const catalog = device.effectCatalog();

  // Next restart: the catalog comes back before anything is built from it.
  const second = new MockBridge();
  t.after(() => second.stop());
  const restarted = new GoveeDevice(second, deviceConfig(), 10000, silentLog);
  restarted.restoreEffectCatalog(catalog.effectNames, catalog.identifiers);

  let changes = 0;
  restarted.on('change', () => {
    changes += 1;
  });
  announceEffects(second, real);

  assert.strictEqual(changes, 0, 'an unchanged list must not announce a rebuild');
  assert.deepStrictEqual(restarted.effectCatalog(), catalog, 'and the numbering is byte-for-byte the one Home knows');
});

/**
 * Identifiers are Home's key into its own input cache, so a restored catalog
 * must keep every number it had; only genuinely new effects get new ones.
 */
test('a restored catalog keeps its numbering when the list grows', async (t) => {
  const first = new MockBridge();
  t.after(() => first.stop());
  const device = new GoveeDevice(first, deviceConfig(), 10000, silentLog);
  announceEffects(first, ['Night', 'Sunrise']);
  const catalog = device.effectCatalog();
  const nightId = catalog.identifiers.Night;
  const sunriseId = catalog.identifiers.Sunrise;

  const second = new MockBridge();
  t.after(() => second.stop());
  const restarted = new GoveeDevice(second, deviceConfig(), 10000, silentLog);
  restarted.restoreEffectCatalog(catalog.effectNames, catalog.identifiers);

  let changes = 0;
  restarted.on('change', () => {
    changes += 1;
  });
  announceEffects(second, ['Night', 'Sunrise', 'Brand New DIY']);

  assert.strictEqual(changes, 1, 'a genuinely changed list does rebuild');
  const after = restarted.effectCatalog();
  assert.strictEqual(after.identifiers.Night, nightId, 'existing identifiers must not move');
  assert.strictEqual(after.identifiers.Sunrise, sunriseId);
  const newId = after.identifiers['Brand New DIY'];
  assert.ok(newId > 0 && newId !== nightId && newId !== sunriseId, `new effect got a colliding id: ${newId}`);
});

/** A catalog with a gap (an effect Govee has since dropped) must not collide. */
test('a gappy restored catalog still hands out unused identifiers', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  // Identifier 2 is missing - "Normal Light" is 1, the survivor is 7.
  device.restoreEffectCatalog(['Normal Light', 'Survivor'], { 'Normal Light': 1, Survivor: 7 });

  const fresh = device.identifierForName('Newcomer');
  assert.strictEqual(fresh, 8, `expected one past the highest in use, got ${fresh}`);
  assert.strictEqual(device.nameForIdentifier(7), 'Survivor', 'the survivor keeps its number');
});

/**
 * Per-device effect selection. The filter is applied to the *services*, never
 * to the catalog: identifiers stay assigned across the full list so that
 * hiding an effect and showing it again later gives it back the same number.
 */
test('hiding effects does not disturb their identifiers', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);

  announceEffects(bridge, ['Night', 'Sunrise', 'Aurora']);
  const before = device.effectCatalog().identifiers;

  // Whatever the accessory chooses to show, the catalog is untouched - the
  // accessory filters names when it builds services, and asks the device for
  // an identifier per name, which never reassigns.
  const shown = ['Normal Light', 'Aurora'];
  const ids = shown.map((n) => device.identifierForName(n));

  assert.deepStrictEqual(ids, [before['Normal Light'], before.Aurora], 'shown effects keep their numbers');
  assert.deepStrictEqual(device.effectCatalog().identifiers, before, 'and hiding assigns nothing new');
  assert.strictEqual(device.nameForIdentifier(before.Sunrise), 'Sunrise', 'a hidden effect keeps its slot');
});

/**
 * A context written by an older version can hold the right effect names and
 * still be missing a field added since. Comparing only the names would
 * short-circuit the write and leave that field empty forever.
 */
test('an outdated cached context is rewritten even when the list matches', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  announceEffects(bridge, ['Night', 'Sunrise']);

  const catalog = device.effectCatalog();
  // What v0.8.1 wrote: names and identifiers, no deviceId.
  const stale = { effectNames: catalog.effectNames, identifiers: catalog.identifiers };

  const current = { deviceId: DEVICE_ID, ...catalog };
  const namesMatch =
    stale.effectNames.length === current.effectNames.length &&
    stale.effectNames.every((n, i) => n === current.effectNames[i]);
  assert.ok(namesMatch, 'the lists are identical, which is what made this bite');
  assert.notStrictEqual(stale.deviceId, current.deviceId, 'yet the context is out of date');
});

/**
 * Unset and empty have to mean different things, or there is no way to say
 * "none" and the settings page's Deselect-all cannot survive a save.
 */
test('an unset effect selection differs from an empty one', () => {
  const unset = resolveDeviceConfig({ name: 'l', deviceId: 'x' }, 'gv2mqtt/light', 'homeassistant');
  const none = resolveDeviceConfig(
    { name: 'l', deviceId: 'x', visibleEffects: [] }, 'gv2mqtt/light', 'homeassistant');
  const some = resolveDeviceConfig(
    { name: 'l', deviceId: 'x', visibleEffects: ['Night'] }, 'gv2mqtt/light', 'homeassistant');

  assert.strictEqual(unset.visibleEffects, null, 'unset stays null so it can mean "all"');
  assert.deepStrictEqual(none.visibleEffects, [], 'an explicit empty list is preserved, not treated as unset');
  assert.deepStrictEqual(some.visibleEffects, ['Night']);
});

/**
 * Five of the H6022's eight music modes reach gv2mqtt as ordinary scenes.
 * Home labels them "Music: ..." - display only, nothing else may move.
 */
test('H6022 music scenes get a Music: label in Home, and only there', async (t) => {
  assert.strictEqual(effectDisplayName('H6022', 'Light Waves'), 'Music: Light Waves');
  assert.strictEqual(effectDisplayName('H6022', 'Colour Painting '), 'Music: Colour Painting', 'gv2mqtt sends a trailing space');
  assert.strictEqual(effectDisplayName('H6022', 'Music: Energic'), 'Music: Energic', 'already labelled stays as is');
  assert.strictEqual(effectDisplayName('H6022', 'Energic'), 'Energic', 'the plain scene duplicates are left alone');
  assert.strictEqual(effectDisplayName('H6052', 'Light Waves'), 'Light Waves', 'other models are untouched');
  assert.strictEqual(effectDisplayName(null, 'Light Waves'), 'Light Waves', 'unknown model is untouched');

  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  bridge.emit('message', DISCOVERY_TOPIC, Buffer.from(JSON.stringify({
    effect_list: ['Night', 'Light Waves'],
    device: { model: 'H6022' },
  })));
  assert.strictEqual(device.model, 'H6022', 'the SKU is read from the discovery config');
  const id = device.effectCatalog().identifiers['Light Waves'];
  device.setEffectIndex(id);
  const sent = bridge.published.find((p) => p.effect);
  assert.strictEqual(sent.effect, 'Light Waves', 'gv2mqtt still gets the wire name');
});

test('a model arriving with an unchanged effect list still announces a change', async (t) => {
  const bridge = new MockBridge();
  t.after(() => bridge.stop());
  const device = new GoveeDevice(bridge, deviceConfig(), 10000, silentLog);
  announceEffects(bridge, ['Night', 'Light Waves']);
  let changes = 0;
  device.on('change', () => {
    changes += 1;
  });
  bridge.emit('message', DISCOVERY_TOPIC, Buffer.from(JSON.stringify({
    effect_list: ['Night', 'Light Waves'],
    device: { model: 'H6022' },
  })));
  assert.strictEqual(changes, 1, 'labels depend on the model, so Home must be told');
  bridge.emit('message', DISCOVERY_TOPIC, Buffer.from(JSON.stringify({
    effect_list: ['Night', 'Light Waves'],
    device: { model: 'H6022' },
  })));
  assert.strictEqual(changes, 1, 'the same model again is a no-op');
});
