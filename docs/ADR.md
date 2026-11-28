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
- Installed as a git dependency; not published to npm.

**Implemented in v0.1.0 (2026-11-27).**

- `tsconfig.json`, `eslint.config.js`, `.gitignore`, `.npmignore`, `LICENSE`
  and `.github/workflows/build.yml` are the template's files, unchanged
  (template commit `7ce4f8d`). The package is ESM (`"type": "module"`), as
  in the template.
- Dropped from the template: the `homebridge-lib` dependency. The template
  uses it only for Eve custom services, and its own comment marks that as
  needed only for services HomeKit does not support. Also dropped:
  `nodemon` and `ts-node`, which serve only its `watch` script.
- Added: a `prepare` script (`npm run build`). npm runs it when it installs
  a git dependency, so the container compiles the plugin on install. The
  predecessor relies on the same mechanism.
- `"private": true` stays. The template says to remove it only before
  publishing, and this package is not published.
- Verified on the Pi in throwaway containers (`node:22-alpine` v22.23.5,
  `node:24-alpine` v24.22.3, `node:26-alpine` v26.13.1): `npm install`,
  `npm run lint` and `npm run build` exit 0. Homebridge 2.5.0 then loads
  the plugin with `--network none`. Without `apiKey` it logs "No Govee API
  key configured; the plugin is not starting."; with a key it starts.
  There were no errors or warnings.
