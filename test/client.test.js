import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GoveeApiError, GoveeClient, GoveeHttpError, GoveeRateLimitError } from '../dist/govee/client.js';
import { fakeClock, fakeFetch, fixture } from './helpers.js';

const BASE = 'https://openapi.api.govee.com/router/api/v1';
const LAMP = { sku: 'H6022', device: 'AA:BB:CC:DD:EE:FF:00:03' };

function client(respond, clock = fakeClock()) {
  const fetch = fakeFetch(respond);
  return { api: new GoveeClient({ apiKey: 'test-key', fetch, clock }), fetch, clock };
}

test('getDevices sends GET /user/devices with the key header and returns data', async () => {
  const { api, fetch } = client(() => ({ body: fixture('devices') }));
  const devices = await api.getDevices();
  assert.equal(devices.length, 8);
  assert.deepEqual(devices.map((d) => d.sku), ['H6052', 'H7140', 'H6022', 'H1741', 'H600B', 'H600B', 'H1162', 'H1741']);
  const call = fetch.calls[0];
  assert.equal(call.url, `${BASE}/user/devices`);
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.headers['Govee-API-Key'], 'test-key');
  assert.equal(call.init.headers['Content-Type'], 'application/json');
  assert.equal(call.body, undefined);
});

test('getState posts the documented body and returns payload.capabilities', async () => {
  const { api, fetch } = client(() => ({ body: fixture('state-H6022') }));
  const states = await api.getState(LAMP);
  assert.equal(fetch.calls[0].url, `${BASE}/device/state`);
  assert.equal(fetch.calls[0].init.method, 'POST');
  assert.deepEqual(fetch.calls[0].body.payload, LAMP);
  assert.match(fetch.calls[0].body.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(states.find((s) => s.instance === 'powerSwitch').state.value, 1);
});

test('control posts payload.capability as documented', async () => {
  const { api, fetch } = client(() => ({ body: { code: 200, msg: 'success' } }));
  const cap = { type: 'devices.capabilities.on_off', instance: 'powerSwitch', value: 0 };
  await api.control(LAMP, cap);
  assert.equal(fetch.calls[0].url, `${BASE}/device/control`);
  assert.deepEqual(fetch.calls[0].body.payload, { ...LAMP, capability: cap });
});

test('scenes and DIY scenes return payload.capabilities', async () => {
  const { api } = client((url) => ({ body: fixture(url.endsWith('diy-scenes') ? 'diy-scenes-H6022' : 'scenes-H6022') }));
  const scenes = await api.getScenes(LAMP);
  assert.equal(scenes[0].instance, 'lightScene');
  assert.equal(scenes[0].parameters.options.length, 96);
  const diy = await api.getDiyScenes(LAMP);
  // Measured: the response type is dynamic_scene, not the docs example's diy_color_setting.
  assert.equal(diy[0].type, 'devices.capabilities.dynamic_scene');
  assert.equal(diy[0].instance, 'diyScene');
});

test('an HTTP 200 with a body code of 400 is a GoveeApiError carrying msg', async () => {
  const { api } = client(() => ({ body: fixture('scenes-H7140') }));
  await assert.rejects(api.getScenes({ sku: 'H7140', device: 'AA:BB:CC:DD:EE:FF:00:02' }), (err) => {
    assert.ok(err instanceof GoveeApiError);
    assert.equal(err.code, 400);
    assert.equal(err.apiMessage, 'devices not support this instance');
    return true;
  });
});

test('HTTP 401 (a bad key, measured) is a GoveeHttpError', async () => {
  const { api } = client(() => ({ status: 401, body: '' }));
  await assert.rejects(api.getDevices(), (err) => err instanceof GoveeHttpError && err.status === 401);
});

test('HTTP 429 and a body code of 429 are GoveeRateLimitError, sent once', async () => {
  const http = client(() => ({ status: 429, body: '' }));
  await assert.rejects(http.api.getState(LAMP), GoveeRateLimitError);
  assert.equal(http.fetch.calls.length, 1);
  const body = client(() => ({ body: { code: 429, msg: 'too many request' } }));
  await assert.rejects(body.api.getState(LAMP), GoveeRateLimitError);
  assert.equal(body.fetch.calls.length, 1);
});

test('control waits once a device used its burst of 6; another device does not', async () => {
  const { api, clock } = client(() => ({ body: { code: 200, msg: 'success' } }));
  const cap = { type: 'devices.capabilities.on_off', instance: 'powerSwitch', value: 1 };
  for (let i = 0; i < 6; i++) {
    await api.control(LAMP, cap);
  }
  assert.deepEqual(clock.sleeps, []);
  await api.control({ sku: 'H6052', device: 'AA:BB:CC:DD:EE:FF:00:01' }, cap);
  assert.deepEqual(clock.sleeps, []);
  await api.control(LAMP, cap);
  assert.deepEqual(clock.sleeps, [500]);
});

test('getState waits once a device used its 30 per minute', async () => {
  const { api, clock } = client(() => ({ body: fixture('state-H6022') }));
  for (let i = 0; i < 30; i++) {
    await api.getState(LAMP);
  }
  assert.deepEqual(clock.sleeps, []);
  await api.getState(LAMP);
  assert.deepEqual(clock.sleeps, [2_000]); // 30 per 60 s -> one every 2 s
});
