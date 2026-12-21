# Architecture Decision Records: homebridge-govee-direct

Each decision states what it rests on: a documentation page, a source file
or a measurement. A behaviour that differs from the documentation is measured
first and recorded here, with the date and the method, before code depends
on it.

## ADR-1: Official Platform API only (2026-11-27)

**Decision.** The plugin talks only to the documented endpoints on
`https://openapi.api.govee.com/router/api/v1/`: `user/devices`,
`device/control`, `device/state`, `device/scenes` and `device/diy-scenes`.
It does not use undocumented endpoints (such as `app2.govee.com`), account
login, AWS IoT or the LAN API.

**Consequence.** The effect "Sunny" on the H1741 is not offered. Measured on
2026-11-27, it is the only effect that govee2mqtt shows for our lamps and
that the official scene list lacks: it comes from the undocumented
`app2.govee.com/appsku/v1/light-effect-libraries`. The H6022, H6052 and
H600B lists are identical in both sources.

## ADR-2: Commands are built from the device's capability list (2026-11-27)

**Decision.** Ranges, enum values and required struct fields come from the
device's entry in `GET user/devices`, not from constants in the code.

**Source.** Govee *Control You Device*: the control value is "defined in
'/router/api/v1/user/devices', see the parameters".

**Example.** `music_setting` / `musicMode` on the H6022 and on the H6052
requires `musicMode` and `sensitivity`; `autoColor` and `rgb` are optional
(the `required` flags in our devices' capability lists, 2026-11-27). Mode
numbers differ per model: Energic is 5 on the H6022 and 3 on the H6052.

## ADR-3: Client-side rate limiting (2026-11-27)

**Source.** The table under the 429 note in Govee's *Control You Device*,
*Get Device State* and *Get You Devices* pages:

| Endpoint | Scope | Rate | Burst |
| --- | --- | --- | --- |
| `user/devices` | account | 30 / minute | 30 |
| `device/control` | account | 12 / second | 80 |
| `device/control` | device | 2 / second | 6 |
| `device/state` | device | 30 / minute | 30 |
| `device/scenes` | device | 30 / minute | 30 |

The documentation lists no daily limit. Responses carry no rate-limit
headers (checked 2026-11-27). On HTTP 429 a command is not retried blindly:
the plugin logs a warning, and HomeKit receives the real state from the next
state read.

**Measured load (govee2mqtt log, 2026-11-25 to 2026-11-27).** 206 to 258
control calls and 854 to 1026 state calls a day. The peak was 4 control
calls in one second to one device, 43 times since October; that fits within
the burst of 6. No 429 was ever logged.

## ADR-4: No event broker (2026-11-27)

**Source.** Govee *Subscribe Device Event*: `mqtts://mqtt.openapi.govee.com:8883`
carries `devices.capabilities.event` only.

**Measurement.** None of our lamps lists an `event` capability; only the
H7140 lists `lackWaterEvent`. A 10-minute subscription (2026-11-27,
23:34 to 23:44 UTC) received no message while 12 lamp commands were sent.
Device state therefore comes from polling `device/state`.

## ADR-5: New platform name and a new bridge (2026-11-27, owner's decision)

**Decision.** The platform name is `GoveeDirect`, not the predecessor's
`GoveeGv2Mqtt`. The plugin runs on its own child bridge, which is paired with
the Home app separately.

**Consequence.** Homebridge hands cached accessories to a renamed plugin
only when the new plugin registers the same platform name (Homebridge 2.5.0
`dist/bridgeService.js`, the restore loop). With a new name, accessories do
not move over: automations and scenes are re-created in the Home app.
Because the two platform names differ, both plugins can run side by side
during the switch-over. Homebridge rejects only two plugins that register
one platform name ("ambiguous platform name", `dist/pluginManager.js`,
`getPluginByActiveDynamicPlatform`).

While both run, a lamp has Adaptive Lighting enabled in at most one of its
two accessories.

## ADR-6: Packaging per the Homebridge plugin template (2026-11-27)

**Source.** [homebridge-plugin-template](https://github.com/homebridge/homebridge-plugin-template)
and the [Verified Plugins requirements](https://github.com/homebridge/plugins/wiki/Verified-Plugins)
(revision of 2026-11-01).

- Dynamic platform; `keywords` include `homebridge-plugin` and `supports-hap`.
- `engines`: `node ^22.12.0 || ^24.0.0 || ^26.0.0`, `homebridge ^1.8.0 || ^2.0.0`.
- `config.schema.json` with `pluginAlias` = `GoveeDirect`.
- Files are written only inside the Homebridge storage directory.
- The plugin catches and logs its own errors, and does not start unless it is
  configured.
- Installed as a git dependency; not published to npm. Changed in v0.3.5:
  published to npm (ADR-17).

**Implemented in v0.1.0 (2026-11-27).**

- `tsconfig.json`, `eslint.config.js`, `.gitignore`, `.npmignore`, `LICENSE`
  and `.github/workflows/build.yml` are the template's files, unchanged
  (template commit `7ce4f8d`). One exception, added in v0.2.0:
  `tsconfig.json` has `"types": ["node"]`. TypeScript 6.0 changed the
  default of `types` to `[]`, so `@types/node` is no longer picked up on its
  own ([Announcing TypeScript 6.0](https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/),
  section "`types` now defaults to `[]`"). The template imports no Node
  module, so it does not need this; the API client imports `node:crypto`. The package is ESM (`"type": "module"`), as
  in the template.
- Dropped from the template: the `homebridge-lib` dependency. The template
  uses it only for Eve custom services, and its own comment marks that as
  needed only for services HomeKit does not support. Also dropped:
  `nodemon` and `ts-node`, which serve only its `watch` script.
- Added: a `prepare` script (`npm run build`). npm runs it when it installs
  a git dependency, so the container compiles the plugin on install. The
  predecessor relies on the same mechanism.
- `"private": true` stays. The template says to remove it only before
  publishing, and this package is not published. Removed in v0.3.5 (ADR-17).
- Verified on the Pi in throwaway containers (`node:22-alpine` v22.23.5,
  `node:24-alpine` v24.22.3, `node:26-alpine` v26.13.1): `npm install`,
  `npm run lint` and `npm run build` exit 0. Homebridge 2.5.0 then loads
  the plugin with `--network none`. Without `apiKey` it logs "No Govee API
  key configured; the plugin is not starting."; with a key it starts.
  There were no errors or warnings.

## ADR-7: The Govee API client (v0.2.0, 2026-11-27)

`src/govee/client.ts`, `src/govee/rate-limiter.ts` and `src/govee/capabilities.ts`.
Since v0.3.0 the platform uses them through DirectBridge (ADR-8).

**Requests.** These are as documented: `GET /user/devices`, and
`POST /device/state`, `/device/control`, `/device/scenes` and
`/device/diy-scenes` with `{"requestId", "payload": {"sku", "device", ...}}`.
The headers are `Govee-API-Key` and `Content-Type: application/json`.
`requestId` is a fresh `crypto.randomUUID()`. The documentation calls it a
"unique id in this request".

**Rate limits.** Each documented limit (ADR-3) is a token bucket: capacity
`burst`, refilled at `rpu` per unit. This is a reading of the table, not
something Govee spells out. The "Equivalent" column (12/s gives 720/min)
agrees with it. A request waits for a token and does not fail. Waiting
requests are admitted in arrival order. A control request takes a token
from its device's bucket and from the account bucket. `diy-scenes` is not
in Govee's table, so no client-side limit is applied to it.

**Errors**, measured against the live API on 2026-11-27:

| Situation | What Govee returns | Thrown as |
| --- | --- | --- |
| Invalid API key | HTTP 401, empty body | `GoveeHttpError` (status 401) |
| Unknown device id | HTTP 200, `{"code":400,"msg":"devices not exist"}` | `GoveeApiError` |
| Scenes on a device without them (H7140, H1162) | HTTP 200, `{"code":400,"msg":"devices not support this instance"}` | `GoveeApiError` |
| Rate limit | HTTP 429 per the documentation (not provoked) | `GoveeRateLimitError`, never retried |
| `/device/state` for a known device, once (2026-11-29 15:03, H1741, in the live log) | `{"code":404,"msg":"H1741 not found"}` | `GoveeApiError`; the next read worked |

A body `code` of 429 is treated the same as HTTP 429. Govee documents no
response body for `/device/control`. Success there means a 2xx status and a
body `code` that is absent or 200.

**Timeout.** 15 s per request. Govee documents no value; this is our choice.
govee2mqtt uses 60 s (`platform_api.rs`).

**Capability values** (`buildControl`):

- An INTEGER must lie inside its range.
- An ENUM must equal one of its option values.
- A STRUCT must carry every field marked `required`. Fields the device does
  not list are rejected.
- Values outside these rules are rejected, not clamped: turning a HomeKit
  value into a Govee one is the caller's job.
- A STRUCT ENUM whose options are groups (`{name, options}` or
  `{name, defaultValue}`) allows the values of the group named after the
  option selected in the struct's other ENUM field. This matches the
  documented `work_mode` example (H713B) and our H7140, where `modeValue`
  1 to 9 belongs to `workMode` Manual and Auto allows only 0.

**State.** `stateValues` drops entries whose value is empty, because the
documentation says an empty value means the instance "does not support
query". `isOnline` reads `devices.capabilities.online`. The documentation
says that when it is false, the rest "is historical data and has no
reference significance".

**Measured differences from the documentation's examples.**

- `/device/diy-scenes` returns its capability with type
  `devices.capabilities.dynamic_scene`, as `GET /user/devices` lists it. The
  documentation's example shows `devices.capabilities.diy_color_setting`.
- The DIY lists of our lamps are empty (0 options).

**Tests.** 21 tests in `test/` (`node --test`) run against anonymised
responses from our devices (`test/fixtures`). The device ids are replaced by
`AA:BB:CC:DD:EE:FF:00:nn` and the names by `<SKU> #n`, because the
repository is public. `fetch` and the clock are injected, so no test touches
the network or waits in real time. All tests pass on Node 22.23.5, 24.22.3
and 26.13.1.

**Live check (read-only), 2026-11-27, on the Pi.** The client read all 8
devices, their state, scenes and DIY scenes in 3.4 s.

| Model | Scene options |
| --- | --- |
| H6052 | 43 |
| H6022 | 96 |
| H1741 | 79 |
| H600B | 63 |

For the H7140 and the H1162 the scene endpoints answer with the
`GoveeApiError` above. The H1162 reports `online: false`. No control
request was sent.

## ADR-8: The HomeKit layer behind an in-process bus (v0.3.0, 2026-11-27)

**Decision.** These files come from homebridge-govee-gv2mqtt v0.12.2
(`ea086cf`): `govee-device.ts`, `humidifier.ts`, `light-accessory.ts`,
`effects-accessory.ts`, `alert-accessory.ts`, `effects.ts`, `color.ts` and
`tlv.ts`. They carry every behaviour decided and measured there: coalescing,
per-property echo handling, hub bursts, power-on at 100 %, asking before an
Adaptive Lighting nudge, the humidifier model and the effect catalog cache.

They still talk the way they talked to govee2mqtt: publish on a channel, and
receive reports and discovery messages on channels. The channel names and
payloads are unchanged. An in-process `LocalBus` (`src/bus.ts`) carries
them, with no broker and no network. `DirectBridge` (`src/direct-bridge.ts`)
answers through the API client.

**Why.** It is the smallest change at the boundary. 61 tests of the
predecessor (lamps and humidifier) now pass unchanged, on HAP-NodeJS 2.3.0,
the version Homebridge 2.5.0 uses. Those tests pin down the behaviour the
owner confirmed on the real lamps.

**Changes made while porting:**

- CommonJS became ESM.
- `MqttClient` became the `Bus` interface.
- Four log texts no longer name MQTT or gv2mqtt.
- Lint fixes that change no behaviour: string quotes, function order, and
  definite assignment in `hueSatToRgb`. The typed-event declaration merge in
  `GoveeDevice` carries an eslint-disable comment for that one rule.

**What DirectBridge does.** Where Govee's API leaves a choice, it does what
govee2mqtt did (wez/govee2mqtt `6f5a844`), because the ported echo handling
was tuned against that behaviour:

- **Light command order** (`hass.rs` `mqtt_light_command`): OFF is
  powerSwitch 0. Otherwise the bridge sends brightness, then an effect (which
  ends the command), then colour, then colour temperature. It sends
  powerSwitch 1 only when none of those was given. Brightness and colour
  temperature are clamped to the device's range here, before the strict
  client checks them. Kelvin is floor(1 000 000 / mired).
- **Effects** are matched by name, case-insensitively. Music modes go out
  as `{musicMode, sensitivity: 100, autoColor: 1}`, the values govee2mqtt
  sent. A colour or colour temperature clears the active effect
  (`set_active_scene`).
- **Effect list:** scene, DIY, snapshot and mode options with names, plus
  `Music: <mode>`. It is sorted by lower-case name and exact duplicates are
  dropped (`sort_and_dedup_scenes`). It is announced with `device.model`, the
  SKU.
- **Reads:** the device is read 5 s after a command, every `pollIntervalMs`
  (default 900 s, govee2mqtt's `POLL_INTERVAL`), and on request. Every
  successful read is reported (`poll_platform_api` → `notify_of_state_change`).
- **Report format:** a light report uses the color_temp form when
  colorTemperatureK is non-zero, else the rgb form (`light.rs`
  `notify_state`).
- **Humidifier:** power is powerSwitch. The mist level is workMode
  `{workMode: 1, modeValue: N}`. The night light is nightlightToggle plus
  brightness and colorRgb. The level is reported only while workMode is 1,
  as govee2mqtt's `WorkModeNumber`.

**Deliberate differences from govee2mqtt:**

- No state is reported while `online` is false, because Govee's
  documentation calls that state historical. For a humidifier the online
  status is still sent, so HomeKit shows *No Response*.
- One read 5 s after each command batch, not one after each capability.
- No undocumented scene source (ADR-1).

**Platform lifecycle** (`src/platform.ts`, new). This replaces the
predecessor's MQTT discovery.

- Devices and their kind come from `GET /user/devices`: a light is
  `devices.types.light`, a humidifier is `devices.types.humidifier`, and
  other types are not exposed.
- The device's API entry is kept in the main accessory's context. When the
  list cannot be read at startup, cached devices are set up from it.
- Cached accessories that nothing claims are pruned only after the first
  successful list.
- A device missing from two lists in a row leaves HomeKit. It is kept in
  `persist/homebridge-govee-direct.removed.json` and comes back when it
  returns to the account. A failed read removes nothing. These rules are
  carried over from the predecessor.
- Ids are compared in the compact form (`compactDeviceId`), so a `devices`
  list from the predecessor works unchanged.

**Settings page** (`homebridge-ui/`), ported. `server.js` is now ESM. It reads
only cached entries whose `plugin` is `homebridge-govee-direct`; Homebridge
writes that field (`dist/platformAccessory.js`, serialize). The predecessor
writes the same context shape with the same ids and may run alongside. The
page matches devices by the compact id. Its platform fields are `apiKey`,
`optimisticCacheMs`, `pollIntervalMs` and `autoDiscover`.

**Tests.** 109 tests, all passing on Node 22.23.5, 24.22.3 and 26.13.1, and
lint is clean:

- 21 for the API client;
- 61 ported from the predecessor, for lamps and the humidifier;
- 17 for the bridge;
- 10 for the platform lifecycle.

The platform tests rebuild cached accessories with
`Accessory.serialize`/`deserialize`, as Homebridge does on a restart.
Homebridge 2.5.0 loads the plugin with a configured lamp and no network. It
logs "Could not read the Govee device list: fetch failed", keeps going, and
removes nothing.

**Not yet measured** (stage 5): how soon `/device/state` reflects a
command. The 10 s echo window and the 5 s read after a command come from
govee2mqtt-era measurements.

## ADR-9: Measured on the real lamp, stage 5 (2026-11-28)

**Setup.**

- Isolation: the govee2mqtt container was stopped, so the predecessor
  could not send its own commands (AL nudges, its off-defence watchdog).
  This was the owner's choice.
- Install: homebridge-govee-direct v0.3.0 from GitHub, in the live
  Homebridge, on its own child bridge with one device, the H6022.
- Method: a script in the Homebridge container used the plugin's own
  `GoveeClient` to send one control and then read `/device/state` about
  once a second, for up to 25 s. The lamp was restored to its prior state
  at the end.

**Result, first series** (clean; the lamp was untouched by anything else):

| Command | Control request | State shows it after | Later reads contradict it |
| --- | --- | --- | --- |
| powerSwitch 0 | 166 ms | 1.36 s | never |
| powerSwitch 1 | 97 ms | 1.15 s | never |
| brightness 30 | 119 ms | 1.20 s | never |
| brightness 80 | 182 ms | 1.24 s | never |
| colorTemperatureK 3000 | 96 ms | 1.18 s | never |
| colorTemperatureK 5000 | 180 ms | 1.32 s | never |
| colorRgb 0xFF0000 | 114 ms | 1.17 s | never |

In every case the first read after about 1.2 s already showed the new value,
and no later read in the 6 s after that showed an older one. There was no
spurious OFF and no out-of-order value.

In the second series, the state reads came every 2 s once the 30-read burst
was spent. All seven commands showed after 1.18 to 1.95 s. From 08:43:22
the owner also operated the lamp from the Home app through the new bridge
(power, brightness, effects; every write logged as `HomeKit set ...`), so
the later changes in that series are theirs, not interference.

Also measured: a colour command sets colorTemperatureK to 0 in the state,
and a colour temperature command sets it back. This is the rule
`DirectBridge` uses to choose between the rgb and color_temp report.

**What it means (not yet acted on).**

- The 5 s read after a command (govee2mqtt's value) is about four times
  longer than Govee needs.
- In these runs, Govee's state API did not show the stale or out-of-order
  reports that the predecessor's echo handling was built for. Those were
  seen through govee2mqtt.
- Any change to `POST_CONTROL_POLL_MS` or to `optimisticCacheMs` is a
  separate decision for the owner, because it changes how the lamps are
  handled.

## ADR-10: Measured on every model (2026-11-28 and 2026-11-29)

**Method.** The same as ADR-9: one control, then `/device/state` read
about once a second until the new value has held for 6 s, or for 25 s.
Every read logged the whole state, so any other change would show. Each
device was put back to its prior state at the end, and the end state was
read back and matched the start. The Homebridge log shows no HomeKit writes
to these devices during the runs, except the one H6052 run marked below.

- **2026-11-29 09:00–09:03 EST.** All lamps were off at the start, and
  nobody was using them. The six lamps ran in parallel, two series of
  seven commands each: power off/on, brightness 30/80, colour temperature
  3000/5000 K, red. Adaptive Lighting was active in HomeKit on both
  H600B.
- **2026-11-28 21:59–22:02 EST.** The H7140 ran alone, two series of
  seven commands: power, mist level, night light on/off, night-light
  brightness and colour.

"After the response" counts from the moment the control request
returned. With six devices at once, the control request itself took up
to 1.4 s.

| Model | Device | Commands | State shows it after the response | Later reads contradict it |
| --- | --- | --- | --- | --- |
| H1741 | Table Lamp | 14 | 1.08–2.00 s | never |
| H1741 | Reading Lamp | 14 | 1.14–1.81 s | never |
| H600B | Candle Left | 14 | 1.11–1.80 s | never |
| H600B | Candle Right | 14 | 1.20–1.82 s | never |
| H6022 | Lava Lamp | 14 | 1.09–2.00 s | never |
| H6052 | Aura Lamp | 14 | 1.17–3.70 s, one never | never |
| H7140 | Smart Humidifier Lite | 14 | 1.06–4.53 s | never |

**H6052 exceptions.**

- *Red, first series.* For 25 s no read showed red: the state stayed at
  5000 K, `colorRgb` 16777215. Red first appeared in the read after the
  next command (power off, 2.5 s after it). Whether the lamp itself was
  red during those 25 s was not observed.
- *3000 K, second series.* This command showed after 3.70 s.
- *Colour temperature.* Whenever the H6052 is in colour-temperature mode,
  it reports `colorRgb` 16777215. In the start state it reported
  9000 K / 16777215.
- *The 2026-11-28 run.* A person used the H6052 from the Home app during
  that run (21:57:48–21:59:25, in the log). That run is not counted.

**H7140 exception.** One control request took 3.79 s. Its value showed
4.53 s after the response.

**What it means (not yet acted on).**

- On six of the seven devices, every command showed within 2.0 s of the
  response.
- The H6052 once kept an older colour in its state for more than 25 s.
  A read in that time would have reported the old colour.
- Any change to `POST_CONTROL_POLL_MS` or `optimisticCacheMs` is the
  owner's decision.

## ADR-11: Switching Adaptive Lighting off removes it from HomeKit (v0.3.1, 2026-11-30)

**Observed.** On 2026-11-30, `adaptiveLighting` was set to `false` for the
H6022 and the child bridge was restarted. HAP (`GET /accessories`) still
listed the three Adaptive Lighting characteristics on its Lightbulb
(`SupportedCharacteristicValueTransitionConfiguration`,
`CharacteristicValueTransitionControl`,
`CharacteristicValueActiveTransitionCount`). The H6052, configured with
`false` from the start, had none.

**Cause** (HAP-NodeJS 2.3.0, `dist/lib`):

- `AdaptiveLightingController.configureServices()` adds the three
  characteristics to the Lightbulb with `getCharacteristic()`.
- `Accessory.serialize()` stores them as ordinary characteristics of the
  service, and `Service.deserialize()` restores them on the next start,
  whether or not a controller is configured.
- Only `handleControllerRemoved()` removes them, and it is called from
  `Accessory.removeController()`, which needs a configured controller.
- v0.3.0 configured the controller only when `adaptiveLighting` was true and
  did nothing otherwise.

**Decision.** When `adaptiveLighting` is false, `LightAccessory` removes
these three characteristics from the Lightbulb if they are present.
HAP-NodeJS raises the configuration number when the accessory database
changes (`AccessoryInfo.js`), so the Home app reads the accessory again.
The unused controller entry that `Accessory.serialize()` keeps for an
unconfigured controller stays in the cache; it is not exposed to HomeKit,
and a later `adaptiveLighting: true` configures the controller as before.

**Tests.** A platform test builds the lamp with Adaptive Lighting, restores
it from the serialized cache with `adaptiveLighting: false`, and checks that
the three characteristics are gone and Color Temperature stays. Without the
change this test fails. 110 tests pass on Node 22.23.5, 24.22.3 and
26.13.1; lint is clean.

## ADR-12: Tests run on the Homebridge version in use (2026-11-30)

**Decision.** The dev dependencies follow the Homebridge that runs the
plugin: `homebridge` `^2.5.1` and `@homebridge/hap-nodejs` `^2.3.1`, the
version Homebridge 2.5.1 depends on (its `package.json`). The earlier
records name the versions they were measured or tested on, and stay as
they are.

**Why.** On 2026-11-30 the Homebridge container on the Pi was moved to the
image of that day. Its start set `homebridge` to 2.5.1 in the storage
directory, so the plugin now runs on Homebridge 2.5.1 with HAP-NodeJS 2.3.1,
while the lockfile still tested on 2.5.0 and 2.3.0.

**Tests.** With the new lockfile, `npm ci`, lint and all 110 tests pass on
Node 22.23.5, 24.22.3 and 26.13.1. The `engines` range
(`homebridge ^1.8.0 || ^2.0.0`) is unchanged.

## ADR-13: Fixes from the review of 2026-11-30 (v0.3.2)

The review read the live bridge (`GET /accessories`, 2026-11-30), the
plugin's log of 2026-11-28 to 2026-11-30 and HAP-NodeJS 2.3.1.

**Hue and Saturation follow the colour temperature.**

- *Rule.* HAP-NodeJS, `AdaptiveLightingController` class documentation:
  on a ColorTemperature write the accessory "MUST convert to a proper
  representation in hue and saturation values", with
  `ColorUtils.colorTemperatureToHueAndSaturation`. The controller sets those
  values itself before each of its writes.
- *Before.* Every state change pushed the cached colour. Measured: the event
  log of 2026-11-28 showed Hue 0 and Saturation 0 every minute; on
  2026-11-30 every lamp held ColorTemperature 204 with Hue 0 / Saturation 0,
  while the table gives saturation 10.2, hue 28.7 for 200 mired.
- *Now.* Outside colour mode, `LightAccessory` shows the converted values,
  for both events and reads. The highest saturation in the table is 64 %
  (500 mired), under the 75 % `colorSaturationThreshold` default, so Home
  writing them back is still taken as a white.

**The colour temperature range is the device's.**

- *Before.* `minMireds`/`maxMireds` defaulted to 111–500. Live, five lamps
  advertised that range, while the H6022, H1741 and H600B list
  `colorTemperatureK` 2700–6500 K. Adaptive Lighting computed temperatures
  Govee then clamped, and the next read reported a different value.
- *Now.* The default is the capability's range in mireds,
  floor(1 000 000 / max K) to floor(1 000 000 / min K): 153–370 for
  2700–6500 K and 111–500 for the H6052. That is the conversion the reports
  use, so every reported value is inside it. A value in config still wins.
  The change alters the accessory database once, so the Home app re-reads it.

**One temperature event per Adaptive Lighting step.** The state read before a
nudge carries the lamp's old temperature. That was pushed to HomeKit, and the
new one followed. Now the report that answers the nudge's question is
applied without an event, and the answer pushes once.

**Commands are merged while they wait.** Each device has one queue for
commands, reads and effect lists, with a 15 s timeout per request. During a
Govee slowdown every queued command used to run in turn, late. Now a light
command that arrives while one is waiting is merged into it
(`mergeLightCommands`: OFF replaces everything and any ON replaces OFF; an
effect drops a pending colour or temperature, either of those drops a pending
effect, a colour drops a pending temperature and the reverse). A state read
that is already waiting answers further requests.

**The effect list is read less often.** Before, every 10-minute device list
re-read both scene lists of every lamp: two requests per lamp, about 1 700 a
day for six lamps, all in the command queue. Now it is read at startup, when
the device's entry in the list changes, and otherwise once a day.

**"On" for a lamp believed lit.** A button press reaches the plugin only with
the next state read. Until then `setOn(true)` on a lamp believed lit in normal
light did nothing (`no-op (already on)`), so a Siri "turn on" or an automation
was lost. Now the Lightbulb sends a bare ON (powerSwitch 1, no brightness or
colour), except inside a hub burst, during an alert, and for the Effects
accessory's Active. That a powerSwitch 1 to a lamp that is already lit changes
nothing on it is not documented by Govee; it was not measured.

**State reports.**

- A state without a power value is not reported. Before, it was read as 0
  and showed a lit lamp off.
- A light going offline, and coming back, is logged at info once. The
  "no state" warning before a nudge no longer names gv2mqtt; it says the read
  failed or the lamp is offline. That was the case in the five warnings of
  2026-11-28/29: no "state poll failed" line accompanied them.

**Smaller.**

- The Effects accessory sets its ConfiguredName only while it is empty, so a
  name given in the Home app survives a restart.
- Accessory Model strings no longer say gv2mqtt.
- The bus lifts Node's listener cap, which warned from the eleventh device.

**Not changed here (owner's decisions).**

- The six Effects accessories are Television accessories on one bridge.
  Homebridge's documentation (`service/Television.md`) says "HomeKit only
  allows one television per bridge" and asks for external accessories.
  Moving them means pairing each one separately and re-creating its
  automations.
- The guards built against govee2mqtt's stale reports: removed on the
  owner's word, see ADR-14.
- The main bridge used the `bonjour-hap` advertiser. The Homebridge wiki
  (mDNS-Options) calls it legacy and recommends Avahi on Linux. On the owner's
  word it was switched on 2026-11-30, 12:10:
  - The container got the host's `/var/run/dbus` and
    `/var/run/avahi-daemon/socket`; `ENABLE_AVAHI=0` stays, so the container
    runs no daemon of its own.
  - `bridge.advertiser` is now `avahi`; child bridges inherit it.
  - Checked afterwards: the log has no fallback to ciao, the avahi journal no
    conflict, and the Mac sees all 11 HAP services from the Pi under their
    old names. The hub (.45) reconnected to all six bridges.

**Tests.** 11 new tests: 121 passed on Node 22.23.5, 24.22.3 and 26.13.1
(118 after ADR-14), and lint is clean. Against the v0.3.1 source, the new Hue/Saturation and range,
single-event, bare-ON and effect-refresh tests fail, and the bridge test file
does not load (`mergeLightCommands` is new).

## ADR-14: The guards against govee2mqtt's stale reports are gone (v0.3.2, 2026-11-30, owner's decision)

**Removed** from `GoveeDevice`:

- *The off watchdog* (`defendPhysicalOff`). After an off nobody commanded, it
  answered any "on" report within 30 s with OFF, up to three times. After an
  off within 20 s of an Adaptive Lighting nudge, it also re-sent OFF.
- *The OFF-after-ON guard* (`isEchoOfOurOwnOn`). It ignored an "off" report
  for 10 s after our own ON.
- *The ON-after-OFF guard* (`isEchoOfOurOwnOff`). It ignored an "on" report
  for 10 s after our own OFF.
- *The effect re-send.* Each effect command went out a second time 5 s later.

**Why.** Each answered something govee2mqtt delivered:

- a spurious OFF a couple of seconds after an effect or colour command;
- stale reports, out of order;
- an effect overtaken by an earlier colour-temperature command;
- Govee settling an old command after a button press.

The Platform API, read directly, showed none of these (ADR-9, ADR-10). Every
command was visible 1.1–2.0 s after its response, the H6052 up to 3.7 s. No
later read contradicted one, and there was no spurious OFF. The H6052's
single colour that never showed in 25 s is a colour, not power, and the
guards did not cover it. Commands for one device are carried out one after
another in DirectBridge's queue, so an earlier command cannot overtake a
later one on our side.

**Kept.**

- The 5 s Adaptive Lighting delay, now a debounce. HAP calls the
  ColorTemperature SET handler for every Brightness write as well as every
  minute, and the delay makes a slider drag one state read instead of one
  per step.
- The read before each nudge (`askThenNudge`).
- The per-property echo window (`optimisticCacheMs`).
- Hub-burst handling and the scene-batch grace.

**Consequences.**

- The read 5 s after a command now shows the power state Govee reports. A
  power command Govee refused shows in HomeKit then; before, an "off" after
  our ON was ignored for 10 s, and the next read came up to 15 minutes
  later.
- A read inside the first ~2 s after a power command can still predate it.
  That happens when an Adaptive Lighting step or the 15-minute read falls
  there. HomeKit can then show the old power state until the read 5 s after
  the command.
- An "on" from the lamp's button or the Govee app shortly after an off is
  believed. It is no longer switched back off.
- Not yet observed on the lamps.

**Tests.** Removed: the two blip tests and the stale-ON-after-OFF test.
Rewritten: the out-of-band-off test now checks that a later "on" is believed
and nothing is sent back. 118 tests pass on Node 22.23.5, 24.22.3 and
26.13.1; lint is clean.

## ADR-15: A light Govee reports offline is *No Response* in HomeKit (v0.3.3, 2026-11-30)

**Before.** While `online` was false, DirectBridge reported nothing for a
light. HomeKit kept showing its last state, and a nudge waiting for that read
timed out after 10 s with a warning; five such warnings appeared in the log
of 2026-11-28/29. The humidifier already showed *No Response*.

**Now.**

- *DirectBridge.* It announces `online` / `offline` on the light's
  availability channel whenever Govee's flag changes, ahead of any state. A
  device that lists no `online` capability counts as online.
- *Reads and HomeKit writes.* While the light is offline, the Lightbulb's
  and the Effects accessory's handlers answer SERVICE_COMMUNICATION_FAILURE.
  It has to be the handlers: HAP-NodeJS never pushes an error set with
  `updateValue`, and an `onGet` takes precedence over it
  (`Characteristic.updateValue`, HAP-NodeJS 2.3.1 documentation). In tests,
  HAP rejects such a request with the bare status code -70402.
- *A refused write* sends nothing, because Govee answers "Device is offline"
  (measured 2026-11-27, H1162). It asks for a state read at once instead, so
  the next tap works as soon as Govee sees the lamp. Otherwise that would
  wait for the next scheduled read, up to 15 minutes.
- *Adaptive Lighting.* The controller's own steps go on, and each one still
  asks first; that read is how the lamp is seen online again. A step whose
  read finds the lamp offline is dropped at once, with an info line instead
  of the 10 s warning.
- *Not changed.* The Alert switch is a switch of the plugin's own and stays
  usable.

**Request load (asked by the owner: count requests only if a limit is in
reach).** Estimated from the code, not counted:

| Source | Requests a day |
| --- | --- |
| State reads every 15 minutes, 7 devices | 672 |
| Device list every 10 minutes | 144 |
| Effect lists | about 12 |
| Adaptive Lighting step on a lit lamp (one read, one control, one read 5 s later) | about 1 800 at most |
| Owner's own commands (the govee2mqtt-era measurement of ADR-3) | about 250 controls plus their reads |

- The Adaptive Lighting figure assumes six lamps lit 16 hours a day with
  about 100 steps each: steps under 5 mired are skipped.
  *Corrected in ADR-16:* the curve stands still at night and around midday,
  and the lamps are lit mostly in the evening, so the real figure is far
  lower.
- Total: about 3 500 a day at most.
- The only daily limit anyone documents is 10 000 a day, and it is for the
  old developer API (govee.readme.io); this API documents none (ADR-3).
- The per-minute and per-device limits are enforced in the client.
- So no counter was added.

**Tests.** Three new tests: the bridge announcing availability, a nudge
dropped on offline, and the platform answering *No Response* and asking
again. 121 pass on Node 22.23.5, 24.22.3 and 26.13.1; lint is clean.

## ADR-16: Every Adaptive Lighting change is sent; the 5 mired threshold is gone (v0.3.4, 2026-11-30, owner's decision)

**Before.** An Adaptive Lighting step was skipped while it was less than
5 mired from the last temperature sent. The threshold came from
homebridge-govee-gv2mqtt (commit 27701f9, 2026-07-15). It had two reasons:

- a step that small was called imperceptible, which nobody measured;
- fewer commands in Govee's cloud gave a button press fewer to race. That
  race was govee2mqtt's late settling, which the Platform API does not show
  (ADR-14).

The lamp lagged behind the curve by up to 4 mired. Where the curve is
nearly flat that lasted hours: around midday it moves 1 to 4 mired an hour.

**Now.** A step is skipped only when its value is the one already sent.
HAP-NodeJS calls the ColorTemperature SET handler every `updateInterval`
(60 s, from the controller) whether or not the value moved
(`AdaptiveLightingController.scheduleNextUpdate`), so sending every call
would cost three requests a minute on a curve that stands still.

**Request load, counted.** The curves Home stored on 2026-11-30
(`persist/ControllerStorage.0ED5359DB02B.json`, three distinct curves, one
of them shared by four lamps) were run minute by minute through HAP's own
formula, at brightness 100. Each step costs three requests (ADR-15).

| Per lamp | Steps with the 5 mired threshold | Changes, all sent now |
| --- | --- | --- |
| Lit all day, range 153-370 mired | 66 | 327 |
| Lit all day, Aura's range 111-500 mired | 95 | 474 |
| Lit 16:47-23:00, range 153-370 mired | about 25 | about 116 |

- With range 153-370 the curve stands at 370 mired from about 19:30 to
  07:00 and at 201-205 mired from 11:00 to 15:00. It moves from 07:00 to
  10:30 and from 15:00 to 19:30.
- On 2026-11-30 the sunset automation lit three lamps at 16:47. That
  evening costs about 1 050 Adaptive Lighting requests, against about 225
  with the threshold.
- Six lamps lit around the clock would cost about 6 000 a day. ADR-15's
  "about 1 800 at most" was a ceiling, not a count.
- Both are far from the one documented daily limit (10 000, old API,
  ADR-3). The per-minute limits (ADR-7) allow several requests a second.

**Tests.** One new test: a 1 mired step is sent with its read, and the same
value again sends nothing and reads nothing. It fails against v0.3.3.
122 pass on Node 22.23.5, 24.22.3 and 26.13.1; lint is clean.

## ADR-17: Published to npm; releases publish through GitHub Actions (v0.3.5, 2026-12-01, owner's decision)

**Why.** The owner wants to install and update the plugin from the Homebridge
UI. The UI's plugin search and its update check both read the npm registry
(homebridge-config-ui-x `src/modules/plugins/plugins.service.ts`, branch
`latest`): the search keeps only packages named `homebridge-*` that carry
the keyword `homebridge-plugin`, and the update button appears when the
registry's `latest` is newer than the installed version. A second reason:
npm 12 does not install git dependencies by default (`allow-git` = `none`,
GitHub Changelog 2026-07-08), so the `github:` install of ADR-6 breaks once
the Homebridge image ships npm 12. The container had npm 11.20.0 on
2026-12-01. homebridge-yeelight-lan went the same way the same day.

**Package changes.**

- `"private": true` removed (ADR-6 kept it only while nothing was
  published).
- `repository.url` gets the `git+` prefix that npm writes itself. Trusted
  publishing checks that this URL matches the repository that publishes.
- README: install from the Homebridge UI or with a plain `npm install`.
- `prepare` (`npm run build`) stays. npm runs it on `npm pack` and
  `npm publish`, which builds `dist/`, and on a git install, which the Pi
  still uses until it moves to npm. A registry install does not run it:
  npm 11.20.0's own docs (`using-npm/scripts.md`) say `prepare` "does not
  run when installing specific packages", and `commands/npm-install-scripts.md`
  counts `prepare` as an install script only "for non-registry sources".
  Installing the packed tarball from a file did print an install-scripts
  warning for `prepare`; a file is a non-registry source.
- No runtime dependency has an install script or comes from git
  (`package-lock.json` has no `hasInstallScript` and no git `resolved`).

**What goes into the package**, measured with `npm pack` in
`node:26-alpine` on the Pi (npm 11.20.0): 61 files, 113.8 kB: `dist/`
(54 files), `homebridge-ui/public/index.html`, `homebridge-ui/server.js`,
`config.schema.json`, `docs/ADR.md`, `README.md`, `LICENSE`,
`package.json`. `.npmignore` keeps out `src/`, `test/`, `.github/` and the
lint and TypeScript configs. `npm install --omit=dev` of that tarball into
an empty project put `dist/index.js` in place. In the same container
`npm ci`, lint and all 122 tests passed.

**Publishing.** The name was free (`https://registry.npmjs.org/homebridge-govee-direct`
answered 404 on 2026-12-01). The first version is published by hand with
2FA, because npm lets a trusted publisher be configured only for a package
that already exists (`npm trust` docs, "Package must exist"). Every later
version is published by `.github/workflows/publish.yml` on a GitHub
release, through trusted publishing (OIDC, no stored token): Node 24, a
check that the release tag equals `v` + `package.json` version, `npm ci`,
lint, tests, `npm publish`. The trusted publisher on npmjs.com must allow
`npm publish` (only `npm stage publish` is ticked by default for
publishers created after 2026-09-03), and it expires unless it publishes
within two days of being created.

## ADR-18: Checked against the Verified Plugins requirements; config schema fixed (v0.3.6, 2026-12-01, owner's decision)

**Why.** The owner wants the plugin verified by Homebridge. The requirements
are on the [Verified Plugins](https://github.com/homebridge/plugins/wiki/Verified-Plugins)
wiki page (last updated 2026-11-01). A verification request is an issue in
homebridge/plugins; a GitHub Action there (`src/plugin-checks`) installs
the plugin from npm, checks it and comments the result.

**The check, run here.** That action's container (homebridge/plugins
`bb28d4a`, `src/plugin-checks/Dockerfile` and `workspace/`) was built and
run on the Pi.

- Against npm 0.3.5 it failed one check: `required: true` on the `name`
  and `deviceId` fields of a device. JSON Schema wants `required` as an
  array on the object. The checker skips its runtime tests while any static
  check fails.
- Fix: `"required": ["name", "deviceId"]` on the device item object, the
  booleans removed.
- Against a tarball with the fix (the checker's install line pointed at
  it), every check passed, runtime included: start without config, with
  only `platform`, with minimal and with full config, with network
  failures, clean exit within 12 s of SIGTERM, restart without a port
  conflict. No unsafe code patterns, no vulnerabilities.
- One item for manual review: a write outside the storage directory, to
  `/workspace/test-area/19`. With a stack trace added to the checker's
  monitor, it is Homebridge's own `StorageService.setItemSync` from
  `BridgeService.saveCachedPlatformAccessoriesOnDisk` during teardown,
  writing to file descriptor 19 (the monitor turns the number into a
  path). It appears in the "no config" scenario too, where this plugin is
  not loaded.

**Requirements the checker does not decide.**

| Requirement | State |
| --- | --- |
| Dynamic platform | yes (`registerPlatform`, `configureAccessory`) |
| On npm, source on GitHub, issues enabled | yes |
| GitHub release with notes for every version | from v0.3.5 on |
| Node 22, 24, 26 | CI runs all three |
| No post-install scripts | none; `prepare` does not run on a registry install (ADR-17) |
| No TTY or special startup | none |
| Settings GUI | `config.schema.json` plus the custom settings page |
| No analytics or tracking | only `openapi.api.govee.com` is called (`src/govee/client.ts`; the checker's HTTP monitor saw only `GET /user/devices` there) |
| Files only in the storage directory | the removed-devices file under `api.user.persistPath()` and, with autoDiscover, `api.user.configPath()`, both paths Homebridge gives the plugin |
| Catches and logs its own errors | the checker's runtime scenarios found no crash |
| Not the same or less functionality than a verified plugin | see below |

**Overlap with a verified plugin.** `@homebridge-plugins/homebridge-govee`
(11.41.0, verified) reads and controls devices over the same OpenAPI when a
key is given, and also over LAN, AWS and Bluetooth. Its `lib/utils/constants.js`
(commit `ad78e97`) lists H6022, H1741, H600B, H6052 and H7140. It has
Adaptive Lighting (`lib/device/light.js`) and a television-style scene
selector fed from the OpenAPI scene, DIY and snapshot lists
(`lib/device/scene-tv.js`). Its code has no Alert switch and no switch-off
at startup; this plugin has both. It has no music modes over the OpenAPI:
the scene selector's `SCENE_SOURCES` are `lightScene`, `nightlightScene`,
`snapshot` and `diyScene`, and music is only two per-light fields
(`musicMode`, `musicModeTwo`) holding a raw `ptReal` code captured from a
Govee "Tap to Run", which needs the Govee login (wiki "Scene, Music, DIY
Modes", 610c33e) and goes out over AWS, LAN or BLE (`buildSceneCommand`).
This plugin lists every `musicMode` option of the OpenAPI capability as an
effect ("Music: ...", `src/direct-bridge.ts`). Whether that is enough is the reviewers'
call; the request has to answer this item.

## ADR-19: A failed scene read keeps the known effects and is retried (v0.3.7, 2026-12-21, owner's decision)

**Observed.** On 2026-12-20 the child bridge restarted at 18:31:26. At
18:31:51 the log says `[Aura Lamp] Discovered 4 real effect(s)`; the H6052
has 47 (43 scenes and 4 music modes). From 18:40 to 19:02 the log shows
Govee's API answering state reads with timeouts and HTTP 504. At 20:28 and
23:00 the effect "Firefly" failed with "is not available for this device".
All 47 were back after the restart of 2026-12-21, 12:52.

**Cause.** `LightLink.refreshEffects` logged a failed scene read at debug
level only and announced whatever was left: the music modes, which come
from the device list. HomeKit then lost the scenes, and the next read was
due a day later. The error of that read is not in the log, because debug
lines are off; a test with an HTTP 504 on `/device/scenes` gives the same
four names.

**Now.**

- The last good answer of `/device/scenes` and of `/device/diy-scenes` is
  kept. A failed read replaces nothing and announces nothing, so HomeKit
  keeps its list, after a restart too (the list is in the accessory cache).
- The read is repeated every 60 s until it works. The interval is our
  choice; the documented limit is 30 a minute per device (ADR-3).
- An outage is logged once as a warning, and once at info when it ends.
- `devices not support this instance` (ADR-7) still means "no scenes" and is
  not retried. Other errors with code 400 are: Govee also sent code 400 with
  `request error: PrematureCloseException` during this outage.
- If only the DIY list fails, the scenes just read can be used at once.

**Limit.** The scene values are not cached across restarts. After a restart
during an outage the effects are listed, but choosing a scene fails until
the first good read.

**Also checked.** The H6052 has no scene named rain: the lists of
2026-07-13 (govee2mqtt), 2026-11-27 (fixture) and 2026-12-21 (live) hold
the same 43 scenes. The H6022 went from 96 scenes to 90 since 2026-11-27
(Flash, Nick, Gary, Judy, ZDP Trio and ZDP Duo are gone).

**Tests.** Four new tests; the two that reproduce the fault fail on v0.3.6.
126 pass on Node 22.24.0, 24.24.0 and 26.15.1; lint is clean.
