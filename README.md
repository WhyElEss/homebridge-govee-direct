# homebridge-govee-direct

A Homebridge dynamic platform plugin that drives Govee lights and humidifiers
through Govee's official [Developer Platform API](https://developer.govee.com/)
directly. It needs no MQTT broker and no bridge process in between.

> **Status: in use.** Since 2026-11-28, v0.3.0 drives all the devices listed
> below. Measurements on the real lamps are in [docs/ADR.md](docs/ADR.md),
> ADR-9. The plugin is the successor of
> [homebridge-govee-gv2mqtt](https://github.com/WhyElEss/homebridge-govee-gv2mqtt),
> which depends on the [govee2mqtt](https://github.com/wez/govee2mqtt) bridge.
> That bridge has had no maintainer activity since April 2026.

## Scope

- **Govee:** only the documented Platform API on `openapi.api.govee.com`
  (*Get You Devices*, *Control You Device*, *Get Device State*, *Get Dynamic
  Scene*). Undocumented Govee endpoints, account login, AWS IoT and the LAN
  API are not used.
- **Commands are built from each device's own capability list,** as returned
  by `GET /router/api/v1/user/devices`: value ranges, enum values and which
  struct fields are required.
- **Govee's published rate limits are enforced client-side,** before a
  request is sent (see [docs/ADR.md](docs/ADR.md)).
- **HomeKit behaviour** (command coalescing, hub brightness bursts, Adaptive
  Lighting, scene effects as Television inputs, the Alert switch and the
  humidifier accessory) is carried over from homebridge-govee-gv2mqtt v0.12.2.

## Devices

The plugin is being built against these devices:

| Model | Device |
| --- | --- |
| H6022 | Govee Table Lamp 2 |
| H6052 | Govee Aura Table Lamp |
| H1741 | Govee Table Lamp Classic |
| H600B | Govee candle light (two units) |
| H7140 | GoveeLife Smart Humidifier Lite |

Govee's device list gives each device a type. Devices of type
`devices.types.light` become lights and `devices.types.humidifier` become
humidifiers. Other types, such as the Music Sync Box (`devices.types.box`),
are not exposed.

## What each light becomes

- **`<name>`**: a Lightbulb with On/Off, Brightness, Hue/Saturation, Color
  Temperature and, optionally, Adaptive Lighting.
- **`<name> Effects`**: a Television accessory whose inputs are the device's
  effects:
  - Govee's scenes for that device (`/device/scenes`);
  - its DIY scenes (`/device/diy-scenes`) and snapshots;
  - its music modes, listed as `Music: <mode>`.

  On the H6022, five more music modes from the Govee app arrive as plain
  scenes (Light Waves, Colour Painting, Hopping, Dandelion, Meteor Shower).
  The plugin shows them as `Music: …` too; this changes the display name
  only. Input 1, "Normal Light", returns the lamp to normal light. Turn this
  accessory off per device with `enableEffects: false`. On the plugin's
  settings page you can choose which effects appear (`visibleEffects`). The
  cap is 97, because HomeKit allows 100 services per accessory.
- **`<name> Alert`** (optional, `enableAlert: true`): a switch for "flash this
  light, then put it back exactly how it was".
  - On: the plugin takes a snapshot of the light's state, effect included,
    and sets `alertHue` / `alertSaturation` / `alertBrightness` (default
    full red).
  - Off: it restores the snapshot.

**Power-on brightness.** Turning a light on without a brightness from HomeKit
brings it up at 100 %. This covers a tap on the tile, Effects *Active* and
"Normal Light". A brightness sent with the power-on (Siri "30 %", a slider
dragged from off) is used instead.

**Adaptive Lighting.** While a light shows a colour temperature, its Hue and
Saturation in HomeKit are that temperature's representation, as HAP-NodeJS
requires. Before each Adaptive Lighting adjustment, the plugin
reads the lamp's state from Govee first. It sends the new colour temperature
only if the lamp is still on and in normal-light mode. This is because a
lamp switched off with its own button is not visible until the next state
read.

## Humidifiers

A humidifier is one accessory with two services:

- **Humidifier:** power, and the mist level as *Fan Speed*. The H7140 has
  nine levels in its Manual mode; 0 % is level 1, not off.
- **Night Light:** on/off, colour and brightness.

Switching the humidifier off puts the light out; switching it on brings the
light back as it was. HomeKit makes *Current Relative Humidity* mandatory;
the device has no sensor, so it stays at 0 %. While Govee reports the device
offline, HomeKit shows *No Response* and nothing is sent.

## How state reaches HomeKit

Govee's event broker carries only events such as "out of water", not
lamp state (docs/ADR.md, ADR-4). State therefore comes from reading each
device:

- every `pollIntervalMs` (default 15 minutes);
- 5 seconds after every command;
- before each Adaptive Lighting adjustment.

A lamp switched with its own button shows the change in HomeKit at the next
of these reads. While Govee reports a device offline, its state is not used:
Govee's documentation calls it historical data. HomeKit then shows the light
and its Effects accessory as *No Response*. A tap sends nothing, but it does
make the plugin read the state at once, so the next tap works as soon as
Govee sees the lamp again.

The account's device list is read at startup and every 10 minutes. A
device's effect list is read at startup, again when its entry in that list
changes, and otherwise once a day. If Govee does not answer, the known effects
stay in HomeKit and the read is repeated every minute until it works.

Commands for one device go to Govee one at a time. A command that arrives
while an earlier one is still waiting is merged into it, so only the latest
intent is sent.

Asking a light that the plugin believes is already on to switch on (Siri,
an automation, the tile) still sends a power-on. A lamp switched off at its
own button looks lit until the next state read, and the command would be lost
otherwise.

- **Removal:** a device that is missing from two lists in a row leaves
  HomeKit, and stays out across restarts. A failed read never removes
  anything.
- **Return:** a removed device comes back when it is in the account again.
- **Startup without the list:** when the list cannot be read at startup,
  devices known from the Homebridge cache still work.

## Install

In the Homebridge UI, open **Plugins**, search for `homebridge-govee-direct`
and install it. Updates appear on the same page.

From the command line: `npm install homebridge-govee-direct` in the
Homebridge storage directory, or `sudo npm install -g homebridge-govee-direct`
on a bare-metal install.

## Configuration

```json
{
  "platform": "GoveeDirect",
  "name": "Govee Direct",
  "apiKey": "<your Govee API key>",
  "devices": [
    { "name": "Lava Lamp", "deviceId": "AA:BB:CC:DD:EE:FF:00:03" }
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `platform` | — | Always `GoveeDirect`. |
| `name` | — | The name shown in the Homebridge log. |
| `apiKey` | — | Your Govee Developer API key, applied for in the Govee Home app under *Settings → Apply for API Key*. Without it the plugin logs `No Govee API key configured; the plugin is not starting.` and does nothing. |
| `autoDiscover` | `false` | Expose every light and humidifier on the account, adding each to `devices`. When off, only the devices listed are exposed. |
| `optimisticCacheMs` | `10000` | For this long after a command, a report on that property is believed only if it agrees with the command. |
| `pollIntervalMs` | `900000` | How often each device's state is read. |
| `devices` | `[]` | One entry per device (below). |

Per device:

| Option | Default | Meaning |
| --- | --- | --- |
| `name`, `deviceId` | — | The accessory name, and the Govee device id, with or without colons. |
| `enabled` | `true` | `false` keeps the device out of HomeKit without deleting its entry. |
| `adaptiveLighting` | `true` | Adaptive Lighting on the Lightbulb. Set to `false`, it also disappears from the Home app after a restart. |
| `enableEffects` | `true` | The Effects accessory. |
| `visibleEffects` | all | Set on the settings page; `[]` means only "Normal Light". |
| `minMireds`, `maxMireds` | the device's range | Colour temperature range shown in HomeKit. By default it is the device's own `colorTemperatureK` range from Govee, converted to mireds (for example 153–370 for 2700–6500 K); 111–500 if Govee lists none. |
| `colorSaturationThreshold` | `0.75` | Below this saturation, a colour picked in Home goes out as a colour temperature. |
| `enableAlert`, `alertHue`, `alertSaturation`, `alertBrightness` | `false`, `0`, `100`, `100` | The Alert switch. |
| `turnOffOnStartup`, `turnOffOnStartupDelayMs` | `false`, `10000` | Switch the light off this long after Homebridge starts. |

Generating a new API key disables every older key on the account at once
(Govee changelog, policy in force from 2026-05-15). Put the new key into
every program that uses the old one, straight after generating it.

## Tests

`npm test` builds and runs 126 tests with `node --test`. They use the real
HAP-NodeJS and anonymised responses captured from the devices above
(`test/fixtures`). No test touches the network.

## License

Apache-2.0
