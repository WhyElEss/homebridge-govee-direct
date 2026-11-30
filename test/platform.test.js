import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import hap from '@homebridge/hap-nodejs';

import { GoveeClient } from '../dist/govee/client.js';
import { GoveeDirectPlatform, platformDeps } from '../dist/platform.js';
import { fakeFetch, fixture } from './helpers.js';

/**
 * The platform's device lifecycle against a fake Govee API and the real HAP-NodeJS. Removing
 * an accessory by mistake loses every scene and automation built on it, so the cases where
 * nothing may be removed matter as much as the removal itself (carried over from the
 * predecessor's platform tests).
 */

class FakePlatformAccessory extends hap.Accessory {
  constructor(displayName, uuid, category) {
    super(displayName, uuid);
    this.category = category;
    this.context = {};
  }
}

const silentLog = Object.assign(() => {}, { debug() {}, info() {}, warn() {}, error() {}, log() {} });
const realSetImmediate = globalThis.setImmediate;
const flush = async () => {
  for (let i = 0; i < 30; i++) {
    await new Promise((resolve) => realSetImmediate(resolve));
  }
};

// Compact ids of the anonymised fixture devices (AA:BB:CC:DD:EE:FF:00:nn).
const AURA = 'AABBCCDDEEFF0001';
const HUMIDIFIER = 'AABBCCDDEEFF0002';
const LAVA = 'AABBCCDDEEFF0003';
const SYNC_BOX = 'AABBCCDDEEFF0007';
const LIST_MS = 600_000;

/**
 * A platform over a fake account. `account.devices` is what GET /user/devices answers;
 * `account.fail` makes it fail. Passing an earlier platform's `dir` is a restart.
 */
function makePlatform(t, platformConfig, { account, cached = [], dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gd-')) } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const fetch = fakeFetch((url, init) => {
    if (url.endsWith('/user/devices')) {
      return account.fail ? { status: 502, body: '' } : { body: { code: 200, message: 'success', data: account.devices } };
    }
    const sku = JSON.parse(init.body).payload.sku;
    if (url.endsWith('/device/state')) {
      const state = fixture(`state-${sku}`);
      if (account.offline) {
        state.payload.capabilities.find((c) => c.instance === 'online').state.value = false;
      }
      return { body: state };
    }
    if (url.endsWith('/device/scenes')) {
      return { body: fixture(`scenes-${sku}`) };
    }
    if (url.endsWith('/device/diy-scenes')) {
      return { body: fixture(`diy-scenes-${sku}`) };
    }
    return { body: { code: 200, msg: 'success' } };
  });
  platformDeps.createClient = (options) => new GoveeClient({ ...options, fetch });

  const configPath = path.join(dir, 'config.json');
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify({ platforms: [{ platform: 'GoveeDirect', ...platformConfig }] }));
  }
  const persistPath = path.join(dir, 'persist');
  fs.mkdirSync(persistPath, { recursive: true });

  const registered = new Map();
  const api = new EventEmitter();
  api.hap = hap;
  api.platformAccessory = FakePlatformAccessory;
  api.user = { configPath: () => configPath, persistPath: () => persistPath };
  api.registerPlatformAccessories = (_p, _n, list) => list.forEach((a) => registered.set(a.UUID, a));
  api.unregisterPlatformAccessories = (_p, _n, list) => list.forEach((a) => registered.delete(a.UUID));
  api.updatePlatformAccessories = () => {};

  const platform = new GoveeDirectPlatform(silentLog, platformConfig, api);
  for (const accessory of cached) {
    registered.set(accessory.UUID, accessory);
    platform.configureAccessory(accessory);
  }
  api.emit('didFinishLaunching');
  const names = () => [...registered.values()].map((a) => a.displayName).sort();
  const savedDevices = () => JSON.parse(fs.readFileSync(configPath, 'utf8')).platforms[0].devices;
  const shutdown = () => api.emit('shutdown');
  return { platform, registered, names, savedDevices, dir, fetch, shutdown };
}

const allDevices = () => fixture('devices').data;

/** What Homebridge hands back after a restart: accessories rebuilt from their serialized cache. */
function fromCache(accessories) {
  return accessories.map((a) => {
    const restored = hap.Accessory.deserialize(hap.Accessory.serialize(a));
    restored.context = JSON.parse(JSON.stringify(a.context));
    restored.category = a.category;
    return restored;
  });
}
const lavaConfig = { name: 'Lava Lamp', deviceId: LAVA };

test('without an API key nothing starts and Govee is never called', async (t) => {
  const { names, fetch } = makePlatform(t, { name: 'Govee Direct' }, { account: { devices: allDevices() } });
  await flush();
  assert.deepEqual(names(), []);
  assert.equal(fetch.calls.length, 0);
});

test('only the devices listed in config are exposed when autoDiscover is off', async (t) => {
  const { names, shutdown } = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account: { devices: allDevices() } });
  await flush();
  assert.deepEqual(names(), ['Lava Lamp', 'Lava Lamp Effects']);
  shutdown();
});

test('a device id in colon form in config matches the same device', async (t) => {
  const { names, shutdown } = makePlatform(t, { apiKey: 'k', devices: [{ name: 'Lava Lamp', deviceId: 'aa:bb:cc:dd:ee:ff:00:03' }] },
    { account: { devices: allDevices() } });
  await flush();
  assert.deepEqual(names(), ['Lava Lamp', 'Lava Lamp Effects']);
  shutdown();
});

test('autoDiscover exposes lights and the humidifier, saves them to config.json, and skips the Sync Box', async (t) => {
  const { names, savedDevices, shutdown } = makePlatform(t, { apiKey: 'k', autoDiscover: true }, { account: { devices: allDevices() } });
  await flush();
  assert.ok(names().includes('H7140 #1'), 'the humidifier is one accessory');
  assert.ok(!names().includes('H7140 #1 Effects'), 'and has no effects accessory');
  assert.ok(!names().some((n) => n.startsWith('H1162')), 'devices.types.box is not exposed');
  assert.equal(names().filter((n) => !n.endsWith('Effects')).length, 7);
  assert.ok(savedDevices().some((d) => d.deviceId === HUMIDIFIER));
  assert.ok(!savedDevices().some((d) => d.deviceId === SYNC_BOX));
  shutdown();
});

test('a disabled device is never exposed', async (t) => {
  const { names, shutdown } = makePlatform(t, { apiKey: 'k', devices: [{ ...lavaConfig, enabled: false }] },
    { account: { devices: allDevices() } });
  await flush();
  assert.deepEqual(names(), []);
  shutdown();
});

test('a device missing from the list twice in a row leaves HomeKit; once is not enough', async (t) => {
  const account = { devices: allDevices() };
  const { names, shutdown } = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account });
  await flush();
  account.devices = allDevices().filter((d) => d.sku !== 'H6022');
  t.mock.timers.tick(LIST_MS);
  await flush();
  assert.deepEqual(names(), ['Lava Lamp', 'Lava Lamp Effects'], 'one miss removes nothing');
  t.mock.timers.tick(LIST_MS);
  await flush();
  assert.deepEqual(names(), []);
  shutdown();
});

test('a failed device list removes nothing, at startup or later', async (t) => {
  const account = { devices: allDevices() };
  const { names, shutdown } = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account });
  await flush();
  account.fail = true;
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(LIST_MS);
    await flush();
  }
  assert.deepEqual(names(), ['Lava Lamp', 'Lava Lamp Effects']);
  shutdown();
});

test('a removed device stays out after a restart and comes back when it returns to the account', async (t) => {
  const account = { devices: allDevices() };
  const first = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account });
  await flush();
  account.devices = allDevices().filter((d) => d.sku !== 'H6022');
  t.mock.timers.tick(LIST_MS);
  await flush();
  t.mock.timers.tick(LIST_MS);
  await flush();
  first.shutdown();
  assert.deepEqual(first.names(), []);
  t.mock.timers.reset();

  const second = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account, dir: first.dir });
  await flush();
  assert.deepEqual(second.names(), [], 'still out after the restart');
  account.devices = allDevices();
  t.mock.timers.tick(LIST_MS);
  await flush();
  assert.deepEqual(second.names(), ['Lava Lamp', 'Lava Lamp Effects'], 'back once it is in the account again');
  second.shutdown();
});

test('when the list cannot be read at startup, a cached device still works and nothing is pruned', async (t) => {
  const account = { devices: allDevices() };
  const first = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account });
  await flush();
  first.shutdown();
  const cached = fromCache([...first.registered.values()]);
  t.mock.timers.reset();

  account.fail = true;
  const second = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account, cached, dir: first.dir });
  await flush();
  assert.deepEqual(second.names(), ['Lava Lamp', 'Lava Lamp Effects']);
  assert.ok(second.fetch.calls.some((c) => c.url.endsWith('/device/scenes')), 'the cached device is set up and reads its scenes');
  second.shutdown();
});

test('switching Adaptive Lighting off in config removes its characteristics restored from the cache', async (t) => {
  const AL_TYPES = [
    hap.Characteristic.SupportedCharacteristicValueTransitionConfiguration,
    hap.Characteristic.CharacteristicValueTransitionControl,
    hap.Characteristic.CharacteristicValueActiveTransitionCount,
  ];
  const lightbulb = (platform) => [...platform.registered.values()]
    .find((a) => a.displayName === 'Lava Lamp').getService(hap.Service.Lightbulb);
  const account = { devices: allDevices() };

  const first = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account });
  await flush();
  for (const type of AL_TYPES) {
    assert.ok(lightbulb(first).testCharacteristic(type), `${type.name} is there while Adaptive Lighting is on`);
  }
  first.shutdown();
  const cached = fromCache([...first.registered.values()]);
  for (const type of AL_TYPES) {
    assert.ok(cached.find((a) => a.displayName === 'Lava Lamp').getService(hap.Service.Lightbulb).testCharacteristic(type),
      `${type.name} comes back from the cache`);
  }
  t.mock.timers.reset();

  const second = makePlatform(t, { apiKey: 'k', devices: [{ ...lavaConfig, adaptiveLighting: false }] },
    { account, cached, dir: first.dir });
  await flush();
  for (const type of AL_TYPES) {
    assert.ok(!lightbulb(second).testCharacteristic(type), `${type.name} is gone once Adaptive Lighting is off`);
  }
  assert.ok(lightbulb(second).testCharacteristic(hap.Characteristic.ColorTemperature), 'the colour temperature stays');
  second.shutdown();
});

test('the colour temperature range is the device\'s own, and Hue/Saturation represent the temperature', async (t) => {
  const { registered, shutdown } = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account: { devices: allDevices() } });
  await flush();
  // The first state read runs at 2 s (H6022 fixture: on, 2700 K). The mocked clock starts
  // at 0, and a report inside the first 10 s would be taken for an echo of a command.
  t.mock.timers.tick(15_000);
  await flush();
  const bulb = [...registered.values()].find((a) => a.displayName === 'Lava Lamp').getService(hap.Service.Lightbulb);
  const ct = bulb.getCharacteristic(hap.Characteristic.ColorTemperature);
  // H6022: colorTemperatureK 2700..6500 -> floor(1e6 / 6500) = 153, floor(1e6 / 2700) = 370.
  assert.deepEqual([ct.props.minValue, ct.props.maxValue], [153, 370]);
  assert.equal(ct.value, 370);
  const expected = hap.ColorUtils.colorTemperatureToHueAndSaturation(370);
  assert.equal(bulb.getCharacteristic(hap.Characteristic.Hue).value, expected.hue);
  assert.equal(bulb.getCharacteristic(hap.Characteristic.Saturation).value, expected.saturation);
  shutdown();
});

test('a light Govee reports offline is No Response in HomeKit, and a write asks Govee again', async (t) => {
  const account = { devices: allDevices(), offline: true };
  const { registered, fetch, shutdown } = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account });
  await flush();
  t.mock.timers.tick(15_000); // the first state read: offline
  await flush();
  const lamp = (name) => [...registered.values()].find((a) => a.displayName === name);
  const on = lamp('Lava Lamp').getService(hap.Service.Lightbulb).getCharacteristic(hap.Characteristic.On);
  const active = lamp('Lava Lamp Effects').getService(hap.Service.Television).getCharacteristic(hap.Characteristic.Active);
  // HAP-NodeJS rejects these requests with the bare status code.
  const failure = (err) => err === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;

  await assert.rejects(on.handleGetRequest(), failure);
  await assert.rejects(active.handleGetRequest(), failure);
  const reads = () => fetch.calls.filter((c) => c.url.endsWith('/device/state')).length;
  const readsBefore = reads();
  await assert.rejects(on.handleSetRequest(true), failure);
  await flush();
  assert.equal(fetch.calls.filter((c) => c.url.endsWith('/device/control')).length, 0, 'nothing is sent to an offline lamp');
  assert.equal(reads(), readsBefore + 1, 'the refused write asks Govee for the state');

  account.offline = false;
  await assert.rejects(on.handleSetRequest(true), failure); // still offline as far as we know; this asks again
  await flush();
  assert.equal(await on.handleGetRequest(), true, 'online again: the state read answers');
  shutdown();
});

test('a colour temperature range in config still wins', async (t) => {
  const { registered, shutdown } = makePlatform(t, { apiKey: 'k', devices: [{ ...lavaConfig, minMireds: 160, maxMireds: 350 }] },
    { account: { devices: allDevices() } });
  await flush();
  const ct = [...registered.values()].find((a) => a.displayName === 'Lava Lamp')
    .getService(hap.Service.Lightbulb).getCharacteristic(hap.Characteristic.ColorTemperature);
  assert.deepEqual([ct.props.minValue, ct.props.maxValue], [160, 350]);
  shutdown();
});

test('the effect list is read at startup and again only after a day or a changed device entry', async (t) => {
  const account = { devices: allDevices() };
  const { fetch, shutdown } = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account });
  await flush();
  const sceneReads = () => fetch.calls.filter((c) => c.url.endsWith('/device/scenes')).length;
  assert.equal(sceneReads(), 1);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(LIST_MS);
    await flush();
  }
  assert.equal(sceneReads(), 1, 'unchanged lists do not re-read the effects');
  account.devices = allDevices().map((d) => (d.device === 'AA:BB:CC:DD:EE:FF:00:03' ? { ...d, deviceName: 'Renamed' } : d));
  t.mock.timers.tick(LIST_MS);
  await flush();
  assert.equal(sceneReads(), 2, 'a changed device entry re-reads them');
  shutdown();
});

test('cached accessories of devices no longer in config are pruned after the first good list', async (t) => {
  const account = { devices: allDevices() };
  const first = makePlatform(t, { apiKey: 'k', devices: [lavaConfig, { name: 'Aura', deviceId: AURA }] }, { account });
  await flush();
  first.shutdown();
  const cached = fromCache([...first.registered.values()]);
  t.mock.timers.reset();

  const second = makePlatform(t, { apiKey: 'k', devices: [lavaConfig] }, { account, cached });
  await flush();
  assert.deepEqual(second.names(), ['Lava Lamp', 'Lava Lamp Effects']);
  second.shutdown();
});
