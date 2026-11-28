# homebridge-govee-direct

A Homebridge dynamic platform plugin that drives Govee lights and humidifiers
through Govee's official [Developer Platform API](https://developer.govee.com/)
directly. It needs no MQTT broker and no bridge process in between.

> **Status: in development.** Nothing here is installable yet. The plugin is
> the successor of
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
  struct fields are required. Nothing per model is hard-coded where the API
  describes it.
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

Other Govee devices may work if the Platform API lists the same
capabilities, but they have not been tested.

## Configuration

The platform name in `config.json` is `GoveeDirect`. Configuration options
will be documented here once the plugin runs.

## License

Apache-2.0
