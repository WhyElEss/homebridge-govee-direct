import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildControl, CapabilityError, findCapability, isOnline, stateValues } from '../dist/govee/capabilities.js';
import { deviceOf, fixture } from './helpers.js';

const cap = (sku, instance) => findCapability(deviceOf(sku).capabilities, instance);

test('INTEGER: inside the device range is accepted, outside is rejected, not clamped', () => {
  assert.deepEqual(buildControl(cap('H6022', 'brightness'), 50),
    { type: 'devices.capabilities.range', instance: 'brightness', value: 50 });
  assert.throws(() => buildControl(cap('H6022', 'brightness'), 0), CapabilityError); // range is 1..100
  assert.throws(() => buildControl(cap('H6022', 'brightness'), 50.5), CapabilityError);
});

test('colour temperature ranges come from each device', () => {
  assert.doesNotThrow(() => buildControl(cap('H6052', 'colorTemperatureK'), 9000));
  assert.throws(() => buildControl(cap('H6022', 'colorTemperatureK'), 9000), CapabilityError); // 2700..6500
  assert.doesNotThrow(() => buildControl(cap('H6022', 'colorTemperatureK'), 2700));
});

test('ENUM: only listed option values', () => {
  assert.equal(buildControl(cap('H6022', 'powerSwitch'), 1).value, 1);
  assert.throws(() => buildControl(cap('H6022', 'powerSwitch'), 2), CapabilityError);
});

test('scene values are sent as the option value from /device/scenes', () => {
  const scenes = fixture('scenes-H6022').payload.capabilities[0];
  const option = scenes.parameters.options[0];
  assert.deepEqual(buildControl(scenes, option.value).value, option.value);
});

test('STRUCT musicMode: required fields per the device, unknown fields rejected', () => {
  const music = cap('H6022', 'musicMode');
  assert.deepEqual(buildControl(music, { musicMode: 5, sensitivity: 100 }).value, { musicMode: 5, sensitivity: 100 });
  assert.throws(() => buildControl(music, { musicMode: 5 }), /required field "sensitivity"/);
  assert.throws(() => buildControl(music, { musicMode: 5, sensitivity: 100, speed: 1 }), /not listed/);
  // Mode numbers are per model: 5 is Energic on the H6022, not a mode on the H6052.
  assert.throws(() => buildControl(cap('H6052', 'musicMode'), { musicMode: 5, sensitivity: 100 }), CapabilityError);
});

test('STRUCT workMode: modeValue is checked against the group of the selected workMode', () => {
  const work = cap('H7140', 'workMode');
  assert.deepEqual(buildControl(work, { workMode: 1, modeValue: 9 }).value, { workMode: 1, modeValue: 9 }); // Manual 1..9
  assert.throws(() => buildControl(work, { workMode: 1, modeValue: 10 }), CapabilityError);
  assert.deepEqual(buildControl(work, { workMode: 3, modeValue: 0 }).value, { workMode: 3, modeValue: 0 }); // Auto: default 0
  assert.throws(() => buildControl(work, { workMode: 3, modeValue: 5 }), /only 0/);
  assert.deepEqual(buildControl(work, { workMode: 2 }).value, { workMode: 2 }); // modeValue is optional
});

test('stateValues leaves out instances whose value is empty ("does not support query")', () => {
  const values = stateValues(fixture('state-H6022').payload.capabilities);
  assert.equal(values.get('powerSwitch'), 1);
  assert.equal(values.get('colorTemperatureK'), 2700);
  assert.equal(values.has('lightScene'), false);
  assert.deepEqual(stateValues(fixture('state-H7140').payload.capabilities).get('workMode'), { workMode: 1, modeValue: 5 });
});

test('isOnline reads devices.capabilities.online', () => {
  assert.equal(isOnline(fixture('state-H6022').payload.capabilities), true);
  assert.equal(isOnline(fixture('state-H1162').payload.capabilities), false);
  assert.equal(isOnline([]), undefined);
});
