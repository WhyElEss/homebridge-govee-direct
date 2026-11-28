# homebridge-govee-direct

A Homebridge dynamic platform plugin that drives Govee lights and humidifiers
through Govee's official [Developer Platform API](https://developer.govee.com/)
directly. It needs no MQTT broker and no bridge process in between.

> **Status: in development.** v0.2.0 installs and starts and contains the
> Govee API client, but does not discover or control any device yet. The
> plugin is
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

```json
{
  "platform": "GoveeDirect",
  "name": "Govee Direct",
  "apiKey": "<your Govee API key>"
}
```

| Option | Required | Meaning |
| --- | --- | --- |
| `platform` | yes | Always `GoveeDirect`. |
| `name` | yes | The name shown in the Homebridge log. |
| `apiKey` | to start | Your Govee Developer API key, applied for in the Govee Home app under *Settings → Apply for API Key*. Without it the plugin logs `No Govee API key configured; the plugin is not starting.` and does nothing. |

Generating a new API key disables every older key on the account at once
(Govee changelog, policy in force from 2026-05-15). Put the new key into
every program that uses the old one, straight after generating it.

The plugin does not discover or control devices yet; this section grows as
it does.

## License

Apache-2.0
