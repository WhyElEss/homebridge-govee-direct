import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GOVEE_LIMITS, TokenBucket } from '../dist/govee/rate-limiter.js';
import { fakeClock } from './helpers.js';

test('limits match the table under the 429 note in the Govee reference', () => {
  assert.deepEqual(GOVEE_LIMITS.devicesPerAccount, { rate: 30, unitMs: 60_000, burst: 30 });
  assert.deepEqual(GOVEE_LIMITS.controlPerAccount, { rate: 12, unitMs: 1_000, burst: 80 });
  assert.deepEqual(GOVEE_LIMITS.controlPerDevice, { rate: 2, unitMs: 1_000, burst: 6 });
  assert.deepEqual(GOVEE_LIMITS.statePerDevice, { rate: 30, unitMs: 60_000, burst: 30 });
  assert.deepEqual(GOVEE_LIMITS.scenesPerDevice, { rate: 30, unitMs: 60_000, burst: 30 });
});

test('a burst goes out at once, the next request waits for one token', async () => {
  const clock = fakeClock();
  const bucket = new TokenBucket(GOVEE_LIMITS.controlPerDevice, clock);
  for (let i = 0; i < 6; i++) {
    await bucket.acquire();
  }
  assert.deepEqual(clock.sleeps, []);
  await bucket.acquire();
  assert.deepEqual(clock.sleeps, [500]); // 2 per second -> one token every 500 ms
});

test('capacity comes back at the documented rate and never above the burst', async () => {
  const clock = fakeClock();
  const bucket = new TokenBucket(GOVEE_LIMITS.controlPerDevice, clock);
  for (let i = 0; i < 6; i++) {
    await bucket.acquire();
  }
  clock.t += 1_000;
  assert.equal(bucket.available(), 2);
  clock.t += 60_000;
  assert.equal(bucket.available(), 6);
});

test('waiting requests are admitted in arrival order', async () => {
  const clock = fakeClock();
  const bucket = new TokenBucket({ rate: 1, unitMs: 1_000, burst: 1 }, clock);
  const order = [];
  await Promise.all([1, 2, 3].map((n) => bucket.acquire().then(() => order.push(n))));
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(clock.t, 2_000);
});
