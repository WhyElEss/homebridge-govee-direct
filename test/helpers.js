import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

/** Loads an anonymised Govee response captured from our devices on 2026-11-27. */
export function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
}

/** The first device of a model in fixtures/devices.json. */
export function deviceOf(sku) {
  return fixture('devices').data.find((d) => d.sku === sku);
}

/** A clock whose sleep() advances time instantly and records each wait. */
export function fakeClock(start = 0) {
  const clock = {
    t: start,
    sleeps: [],
    now: () => clock.t,
    sleep: async (ms) => {
      clock.sleeps.push(ms);
      clock.t += ms;
    },
  };
  return clock;
}

/** A fetch stand-in: answers from `respond(url, init)` and records every call. */
export function fakeFetch(respond) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const { status = 200, body = '' } = await respond(url, init);
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  impl.calls = calls;
  return impl;
}
