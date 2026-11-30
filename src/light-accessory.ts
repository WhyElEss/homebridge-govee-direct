import type { PlatformAccessory, Service } from 'homebridge';
import type { GoveeDirectPlatform } from './platform.js';
import { GoveeDevice, type GoveeDeviceState } from './govee-device.js';

/**
 * "No Response" for a light Govee reports offline (docs/ADR.md, ADR-15), the way the
 * humidifier does it: reads and HomeKit writes fail with SERVICE_COMMUNICATION_FAILURE.
 * It has to be the handlers: HAP-NodeJS never pushes an error set with updateValue, and an
 * onGet handler takes precedence over it (Characteristic.updateValue, documentation).
 */
export function onlineGuard(platform: GoveeDirectPlatform, device: GoveeDevice) {
  const failure = () => new platform.api.hap.HapStatusError(platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  const assertWritable = (what: string) => {
    if (!device.isOnline) {
      device.refusedWhileOffline(what);
      throw failure();
    }
  };
  return {
    read: <T>(value: () => T) => () => {
      if (!device.isOnline) {
        throw failure();
      }
      return value();
    },
    write: (what: string, apply: (value: unknown) => void) => (value: unknown) => {
      device.heard(what, value);
      assertWritable(what);
      apply(value);
    },
    assertWritable,
  };
}

/**
 * Lightbulb accessory: On/Off, Brightness, Hue/Saturation, Color Temperature
 * and (optionally) Adaptive Lighting for a single physical Govee device.
 */
export class LightAccessory {
  private readonly service: Service;

  constructor(
    private readonly platform: GoveeDirectPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly device: GoveeDevice,
  ) {
    const { Service: Svc, Characteristic } = this.platform;

    accessory
      .getService(Svc.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Govee')
      .setCharacteristic(Characteristic.Model, 'Light')
      .setCharacteristic(Characteristic.SerialNumber, device.config.deviceId);

    this.service = accessory.getService(Svc.Lightbulb) ?? accessory.addService(Svc.Lightbulb, device.config.name);
    this.service.setCharacteristic(Characteristic.Name, device.config.name);

    const online = onlineGuard(this.platform, device);

    this.service
      .getCharacteristic(Characteristic.On)
      .onGet(online.read(() => this.device.getState().isOn))
      .onSet(online.write('On', (value) => {
        this.device.setOn(value as boolean, 'lightbulb');
      }));

    this.service
      .getCharacteristic(Characteristic.Brightness)
      .onGet(online.read(() => this.device.getState().brightness))
      .onSet(online.write('Brightness', (value) => {
        this.device.setBrightness(value as number);
      }));

    this.service
      .getCharacteristic(Characteristic.Hue)
      .onGet(online.read(() => this.shownHueSat(this.device.getState()).hue))
      .onSet(online.write('Hue', (value) => {
        this.device.setHue(value as number);
      }));

    this.service
      .getCharacteristic(Characteristic.Saturation)
      .onGet(online.read(() => this.shownHueSat(this.device.getState()).saturation))
      .onSet(online.write('Saturation', (value) => {
        this.device.setSaturation(value as number);
      }));

    this.service
      .getCharacteristic(Characteristic.ColorTemperature)
      .setProps({ minValue: device.config.minMireds, maxValue: device.config.maxMireds })
      .onGet(online.read(() => this.device.getState().mireds))
      // AdaptiveLightingController invokes this SET handler directly (with
      // `{ controller, omitEventUpdate }` as the context argument) for its
      // periodic nudges - and keeps doing so even while the light is off.
      // Writes coming from HomeKit itself (user dragging the temperature
      // slider) arrive without that context, so this is how GoveeDevice
      // tells an automatic background nudge apart from a deliberate change.
      .onSet((value, context) => {
        const fromAdaptiveLighting =
          typeof context === 'object' && context !== null && 'controller' in context;
        if (!fromAdaptiveLighting) {
          this.device.heard('ColorTemperature', value);
          // The controller's own steps go on while offline: each one asks Govee
          // first, and that read is how the lamp is seen online again.
          online.assertWritable('ColorTemperature');
        }
        this.device.setColorTemperature(value as number, fromAdaptiveLighting);
      });

    if (device.config.adaptiveLighting) {
      // getService()/addService() are typed to return the generic `Service` base
      // class rather than the specific `Lightbulb` subclass that
      // AdaptiveLightingController's constructor expects, hence the cast.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const controller = new this.platform.api.hap.AdaptiveLightingController(this.service as any);
      accessory.configureController(controller);

      // In the controller's AUTOMATIC mode HAP-NodeJS emits no event when
      // iOS (re)writes the transition (the UPDATE event exists only in
      // MANUAL mode), but handleActiveTransitionUpdated always pushes a "1"
      // through ActiveTransitionCount via sendEventNotification - which
      // does emit an observable CHANGE event. That's the only available
      // signal that a scene/automation just deliberately (re)enabled
      // Adaptive Lighting, as opposed to the background color-temperature
      // nudges the controller keeps firing regardless of the lamp's mode.
      // A transition restored from cache at startup sets the value directly
      // without a notification, so this can't fire spuriously on boot.
      this.service
        .getCharacteristic(Characteristic.CharacteristicValueActiveTransitionCount)
        .on('change', (change) => {
          if (change.newValue) {
            this.device.noteAdaptiveLightingConfigured();
          }
        });
    } else {
      // The controller adds these three characteristics to the Lightbulb
      // (AdaptiveLightingController.configureServices), and the accessory
      // cache keeps them as ordinary characteristics of the service. Only
      // removeController() of a configured controller takes them away
      // (handleControllerRemoved), so after Adaptive Lighting is switched off
      // in config they would come back from the cache with nothing serving
      // them, and Home would still offer Adaptive Lighting for the lamp.
      for (const type of [
        Characteristic.SupportedCharacteristicValueTransitionConfiguration,
        Characteristic.CharacteristicValueTransitionControl,
        Characteristic.CharacteristicValueActiveTransitionCount,
      ]) {
        if (this.service.testCharacteristic(type)) {
          this.service.removeCharacteristic(this.service.getCharacteristic(type));
        }
      }
    }

    // The end of a hub burst (see GoveeDevice.setBrightness). Sent as an
    // event notification rather than updateValue: HAP only notifies a value
    // that differs from the one it holds, and when the value kept is the last
    // one the hub wrote, the hub may still hold the stale first one we pushed
    // mid-burst. A differing value makes Adaptive Lighting compute the
    // temperature for it; an equal one does not, so the one it computed
    // inside the burst is applied instead.
    device.on('brightnessSettled', (kept: number) => {
      const brightness = this.service.getCharacteristic(Characteristic.Brightness);
      const alFollows = brightness.value !== kept;
      brightness.sendEventNotification(kept);
      if (!alFollows) {
        this.device.applyDroppedAdaptiveLighting();
      }
    });

    device.on('change', (state) => {
      const shown = this.shownHueSat(state);
      this.service.updateCharacteristic(Characteristic.On, state.isOn);
      this.service.updateCharacteristic(Characteristic.Brightness, state.brightness);
      this.service.updateCharacteristic(Characteristic.Hue, shown.hue);
      this.service.updateCharacteristic(Characteristic.Saturation, shown.saturation);
      this.service.updateCharacteristic(Characteristic.ColorTemperature, state.mireds);
    });
  }

  /**
   * Hue and Saturation as HomeKit must see them. In colour mode they are the
   * colour. Otherwise the light shows a colour temperature, and HAP-NodeJS
   * requires Hue/Saturation to be its representation, converted with
   * ColorUtils.colorTemperatureToHueAndSaturation (AdaptiveLightingController,
   * class documentation: "When a write happens to the ColorTemperature
   * characteristic you MUST convert to a proper representation in hue and
   * saturation values"). The controller itself sets these values before each
   * of its writes; pushing the cached colour instead contradicted them with an
   * event on every Adaptive Lighting step (measured 2026-11-28: Hue 0 and
   * Saturation 0 every minute). The highest saturation in that table is 64 %
   * (500 mired), below the 75 % colorSaturationThreshold default, so Home
   * writing these values back is still read as a white.
   */
  private shownHueSat(state: GoveeDeviceState): { hue: number; saturation: number } {
    if (state.mode === 'rgb') {
      return { hue: state.hue, saturation: state.saturation };
    }
    return this.platform.api.hap.ColorUtils.colorTemperatureToHueAndSaturation(state.mireds);
  }
}
