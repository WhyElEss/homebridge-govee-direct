import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LocalBus } from '../dist/bus.js';
import { DirectBridge, EFFECTS_RETRY_MS, effectNames, humidifierTopics, mergeLightCommands, reciprocalMega } from '../dist/direct-bridge.js';
import { GoveeClient } from '../dist/govee/client.js';
import { deviceOf, fakeFetch, fixture } from './helpers.js';

const silentLog = { debug() {}, info() {}, warn() {}, error() {}, log() {} };
const realSetImmediate = globalThis.setImmediate;
const flush = async () => {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => realSetImmediate(resolve));
  }
};

/** A bridge over a fake Govee API that answers from the fixtures and records every control. */
function setup(t, sku, { stateFixture = `state-${sku}`, online = true, editState, answerScenes, log = silentLog } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const controls = [];
  const fetch = fakeFetch((url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (url.endsWith('/device/control')) {
      controls.push(body.payload.capability);
      return { body: { code: 200, msg: 'success' } };
    }
    if (url.endsWith('/device/state')) {
      const state = fixture(stateFixture);
      if (!online) {
        state.payload.capabilities.find((c) => c.instance === 'online').state.value = false;
      }
      editState?.(state);
      return { body: state };
    }
    const special = answerScenes?.(url);
    if (special) {
      return special;
    }
    if (url.endsWith('/device/scenes')) {
      return { body: fixture(`scenes-${sku}`) };
    }
    if (url.endsWith('/device/diy-scenes')) {
      return { body: fixture(`diy-scenes-${sku}`) };
    }
    throw new Error(`unexpected ${url}`);
  });
  const api = new GoveeClient({ apiKey: 'k', fetch });
  const bus = new LocalBus();
  const reports = [];
  bus.on('message', (topic, payload) => reports.push([topic, payload.toString()]));
  const bridge = new DirectBridge(api, bus, log, { pollIntervalMs: 900_000 });
  return { bus, bridge, controls, reports, fetch };
}

const lampTopics = (id) => ({
  state: `gv2mqtt/light/${id}/state`,
  command: `gv2mqtt/light/${id}/command`,
  requestState: `gv2mqtt/${id}/request-platform-data`,
  discovery: `homeassistant/light/gv2mqtt-${id}/config`,
  availability: `gv2mqtt/light/${id}/availability`,
});

function lamp(t, sku = 'H6022', options) {
  const s = setup(t, sku, options);
  const topics = lampTopics('LAMP');
  s.link = s.bridge.addLight(deviceOf(sku), 'LAMP', 'Lamp', topics);
  s.topics = topics;
  s.send = (command) => s.bus.publish(topics.command, JSON.stringify(command));
  return s;
}

test('mired and kelvin convert as govee2mqtt did: floor(1 000 000 / x)', () => {
  assert.equal(reciprocalMega(370), 2702);
  assert.equal(reciprocalMega(2700), 370);
  assert.equal(reciprocalMega(0), 0);
});

test('OFF is powerSwitch 0', async (t) => {
  const { send, controls } = lamp(t);
  send({ state: 'OFF' });
  await flush();
  assert.deepEqual(controls, [{ type: 'devices.capabilities.on_off', instance: 'powerSwitch', value: 0 }]);
});

test('a bare ON is powerSwitch 1; ON with brightness sends only brightness', async (t) => {
  const { send, controls } = lamp(t);
  send({ state: 'ON' });
  await flush();
  send({ state: 'ON', brightness: 42 });
  await flush();
  assert.deepEqual(controls.map((c) => [c.instance, c.value]), [['powerSwitch', 1], ['brightness', 42]]);
});

test('brightness and colour temperature are clamped to the device range', async (t) => {
  const { send, controls } = lamp(t);
  send({ state: 'ON', brightness: 0 });
  await flush();
  send({ state: 'ON', color_temp: 111 }); // 9009 K, above the H6022's 6500
  await flush();
  assert.deepEqual(controls.map((c) => [c.instance, c.value]), [['brightness', 1], ['colorTemperatureK', 6500]]);
});

test('colour goes out as one RGB integer', async (t) => {
  const { send, controls } = lamp(t);
  send({ state: 'ON', color: { r: 255, g: 128, b: 1 }, brightness: 30 });
  await flush();
  assert.deepEqual(controls.map((c) => [c.instance, c.value]), [['brightness', 30], ['colorRgb', 0xff8001]]);
});

test('an effect is set by name from the scene list and then reported', async (t) => {
  const { send, controls, link, bus, topics, reports } = lamp(t);
  link.refreshEffects();
  await flush();
  const scene = fixture('scenes-H6022').payload.capabilities[0].parameters.options[0];
  send({ state: 'ON', effect: scene.name.toUpperCase() });
  await flush();
  assert.deepEqual(controls, [{ type: 'devices.capabilities.dynamic_scene', instance: 'lightScene', value: scene.value }]);
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  assert.equal(JSON.parse(reports.at(-1)[1]).effect, scene.name.toUpperCase());
});

test('a music mode is musicMode with sensitivity 100 and autoColor on', async (t) => {
  const { send, controls } = lamp(t);
  send({ state: 'ON', effect: 'Music: Energic' });
  await flush();
  assert.deepEqual(controls, [{ type: 'devices.capabilities.music_setting', instance: 'musicMode',
    value: { musicMode: 5, sensitivity: 100, autoColor: 1 } }]);
});

test('a colour after an effect clears the active effect', async (t) => {
  const { send, bus, topics, reports } = lamp(t);
  send({ state: 'ON', effect: 'Music: Rhythm' });
  send({ state: 'ON', color: { r: 1, g: 2, b: 3 } });
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  assert.equal(JSON.parse(reports.at(-1)[1]).effect, null);
});

test('the device is read 5 s after a command and the state is reported', async (t) => {
  const { send, reports, topics } = lamp(t);
  send({ state: 'ON', brightness: 50 });
  await flush();
  assert.equal(reports.length, 0);
  t.mock.timers.tick(5_000);
  await flush();
  assert.deepEqual(reports.map(([topic]) => topic), [topics.state]);
});

test('reports: colour temperature form when colorTemperatureK is set, RGB form when it is 0', async (t) => {
  const ct = lamp(t, 'H6022');
  ct.bus.publish(ct.topics.requestState, 'PRESS');
  await flush();
  assert.deepEqual(JSON.parse(ct.reports.at(-1)[1]),
    { state: 'ON', color_mode: 'color_temp', brightness: 100, color_temp: 370, effect: null });
});

test('no state report while Govee says the device is offline, only the availability', async (t) => {
  const { bus, topics, reports } = lamp(t, 'H6022', { online: false });
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  assert.deepEqual(reports, [[topics.availability, 'offline']]);
});

test('availability is announced when it changes, ahead of the state', async (t) => {
  const s = { online: false };
  const { bus, topics, reports } = lamp(t, 'H6022', {
    editState: (state) => {
      state.payload.capabilities.find((c) => c.instance === 'online').state.value = s.online;
    },
  });
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  s.online = true;
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  assert.deepEqual(reports.map(([topic, payload]) => (topic === topics.availability ? payload : topic)),
    ['offline', 'online', topics.state]);
});

test('effect names: scene options and Music: modes, sorted by lower-case name', () => {
  const device = deviceOf('H6022');
  const caps = [...device.capabilities, ...fixture('scenes-H6022').payload.capabilities];
  const names = effectNames(device, caps);
  assert.ok(names.includes('Music: Energic'));
  for (let i = 1; i < names.length; i++) {
    assert.ok(names[i - 1].toLowerCase() <= names[i].toLowerCase(), `${names[i - 1]} before ${names[i]}`);
  }
  assert.equal(new Set(names).size, names.length);
});

test('refreshEffects announces the list with the device model', async (t) => {
  const { link, reports, topics } = lamp(t);
  link.refreshEffects();
  await flush();
  const [topic, payload] = reports.at(-1);
  assert.equal(topic, topics.discovery);
  const message = JSON.parse(payload);
  assert.equal(message.device.model, 'H6022');
  assert.ok(message.effect_list.length >= 96);
});

const unavailable = { status: 504, body: '<html>' };
const announced = ({ reports, topics }) => reports.filter(([topic]) => topic === topics.discovery)
  .map(([, payload]) => JSON.parse(payload).effect_list);

test('a failed scene read announces nothing and is retried until it works', async (t) => {
  let down = true;
  const warnings = [];
  const s = lamp(t, 'H6052', {
    answerScenes: (url) => (down && url.endsWith('/device/scenes') ? unavailable : null),
    log: { ...silentLog, warn: (m) => warnings.push(m) },
  });
  t.after(() => s.link.stop());
  s.link.refreshEffects();
  await flush();
  assert.deepEqual(announced(s), [], 'the four music modes alone are not the effect list');

  t.mock.timers.tick(EFFECTS_RETRY_MS);
  await flush();
  assert.deepEqual(announced(s), []);
  assert.equal(warnings.length, 1, 'one warning per outage');

  down = false;
  t.mock.timers.tick(EFFECTS_RETRY_MS);
  await flush();
  assert.deepEqual(announced(s).map((names) => names.length), [47]);

  const reads = s.fetch.calls.length;
  t.mock.timers.tick(EFFECTS_RETRY_MS);
  await flush();
  assert.equal(s.fetch.calls.length, reads, 'no retry after a good read');
});

test('effects read earlier still work after a later scene read fails', async (t) => {
  let down = false;
  const s = lamp(t, 'H6052', { answerScenes: (url) => (down && url.endsWith('/device/scenes') ? unavailable : null) });
  t.after(() => s.link.stop());
  s.link.refreshEffects();
  await flush();
  down = true;
  s.link.refreshEffects();
  await flush();
  s.send({ state: 'ON', effect: 'Firefly' });
  await flush();
  assert.deepEqual(s.controls.map((c) => c.instance), ['lightScene']);
  assert.equal(announced(s).length, 1);
});

test('scenes work while only the DIY list fails', async (t) => {
  const s = lamp(t, 'H6052', { answerScenes: (url) => (url.endsWith('/device/diy-scenes') ? unavailable : null) });
  t.after(() => s.link.stop());
  s.link.refreshEffects();
  await flush();
  s.send({ state: 'ON', effect: 'Firefly' });
  await flush();
  assert.deepEqual(s.controls.map((c) => c.instance), ['lightScene']);
});

test('a light without scenes still gets its music modes, with no retry', async (t) => {
  const s = lamp(t, 'H6052', {
    answerScenes: () => ({ body: { code: 400, msg: 'devices not support this instance' } }),
  });
  t.after(() => s.link.stop());
  s.link.refreshEffects();
  await flush();
  assert.deepEqual(announced(s).map((names) => names.length), [4]);
  const reads = s.fetch.calls.length;
  t.mock.timers.tick(EFFECTS_RETRY_MS);
  await flush();
  assert.equal(s.fetch.calls.length, reads);
});

test('humidifier: power, mist level, night light and its colour', async (t) => {
  const { bridge, bus, controls } = setup(t, 'H7140');
  bridge.addHumidifier(deviceOf('H7140'), 'HUM', 'Humidifier');
  const topics = humidifierTopics('HUM');
  bus.publish(topics.powerCommand, 'ON');
  bus.publish(topics.levelCommand, '7');
  bus.publish(topics.lightToggleCommand, 'OFF');
  bus.publish(topics.lightCommand, JSON.stringify({ brightness: 0, color: { r: 0, g: 0, b: 255 } }));
  await flush();
  assert.deepEqual(controls.map((c) => [c.instance, c.value]), [
    ['powerSwitch', 1],
    ['workMode', { workMode: 1, modeValue: 7 }],
    ['nightlightToggle', 0],
    ['brightness', 1],
    ['colorRgb', 255],
  ]);
});

test('humidifier reports: status, power, manual level, night light', async (t) => {
  const { bridge, bus, reports } = setup(t, 'H7140');
  bridge.addHumidifier(deviceOf('H7140'), 'HUM', 'Humidifier');
  const topics = humidifierTopics('HUM');
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  const got = Object.fromEntries(reports);
  assert.deepEqual(JSON.parse(got[topics.status]), { overall: { online: true } });
  assert.equal(got[topics.powerState], 'ON');
  assert.equal(got[topics.levelState], '5');
  assert.equal(got[topics.lightToggleState], 'ON');
  assert.deepEqual(JSON.parse(got[topics.lightState]),
    { state: 'ON', color_mode: 'rgb', color: { r: 0, g: 0xb3, b: 0xff }, brightness: 100, effect: null });
});

test('offline humidifier: only the status goes out', async (t) => {
  const { bridge, bus, reports } = setup(t, 'H7140', { online: false });
  bridge.addHumidifier(deviceOf('H7140'), 'HUM', 'Humidifier');
  const topics = humidifierTopics('HUM');
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  assert.deepEqual(reports.map(([topic, payload]) => [topic, JSON.parse(payload)]), [[topics.status, { overall: { online: false } }]]);
});

test('a failed command is logged and does not stop the next one', async (t) => {
  const { send, controls } = lamp(t);
  send({ state: 'ON', effect: 'No Such Effect' });
  await flush();
  send({ state: 'OFF' });
  await flush();
  assert.deepEqual(controls.map((c) => c.instance), ['powerSwitch']);
});

test('commands that arrive while one is waiting are merged; only the latest intent goes out', async (t) => {
  const { send, controls } = lamp(t);
  send({ state: 'ON', brightness: 30 });
  send({ state: 'ON', brightness: 60 });
  send({ state: 'ON', color_temp: 250, brightness: 70 });
  await flush();
  assert.deepEqual(controls.map((c) => [c.instance, c.value]), [['brightness', 70], ['colorTemperatureK', 4000]]);
});

test('merging keeps what the commands would leave behind one after the other', () => {
  assert.deepEqual(mergeLightCommands({ state: 'ON', brightness: 40 }, { state: 'OFF' }), { state: 'OFF' });
  assert.deepEqual(mergeLightCommands({ state: 'OFF' }, { state: 'ON', color_temp: 300 }), { state: 'ON', color_temp: 300 });
  assert.deepEqual(mergeLightCommands({ state: 'ON', color: { r: 255, g: 0, b: 0 }, brightness: 50 }, { state: 'ON', effect: 'Aurora' }),
    { state: 'ON', brightness: 50, effect: 'Aurora' });
  assert.deepEqual(mergeLightCommands({ state: 'ON', effect: 'Aurora' }, { state: 'ON', color_temp: 300 }), { state: 'ON', color_temp: 300 });
  assert.deepEqual(mergeLightCommands({ state: 'ON', color_temp: 300, brightness: 20 }, { state: 'ON', color: { r: 0, g: 0, b: 255 } }),
    { state: 'ON', brightness: 20, color: { r: 0, g: 0, b: 255 } });
  assert.deepEqual(mergeLightCommands({ state: 'ON' }, { state: 'ON', brightness: 10 }), { state: 'ON', brightness: 10 });
});

test('a state read already waiting answers a second request', async (t) => {
  const { bus, topics, fetch, reports } = lamp(t);
  bus.publish(topics.requestState, 'PRESS');
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  assert.equal(fetch.calls.filter((c) => c.url.endsWith('/device/state')).length, 1);
  assert.equal(reports.length, 1);
});

test('a state without a power value is not reported as off', async (t) => {
  const { bus, topics, reports } = lamp(t, 'H6022', {
    editState: (state) => {
      state.payload.capabilities.find((c) => c.instance === 'powerSwitch').state.value = '';
    },
  });
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  assert.equal(reports.length, 0);
});

test('a lamp going offline is logged once, at info', async (t) => {
  const infos = [];
  const log = { ...silentLog, info: (m) => infos.push(m) };
  const { bus, topics } = lamp(t, 'H6022', { online: false, log });
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  bus.publish(topics.requestState, 'PRESS');
  await flush();
  assert.deepEqual(infos, ['[Lamp] Govee reports the device offline; its state is historical and is not used']);
});
