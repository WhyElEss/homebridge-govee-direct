import fs from 'node:fs';
import path from 'node:path';

import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils';

const PLUGIN_NAME = 'homebridge-govee-direct';

/**
 * Serves each configured device's real effect list to the settings page.
 *
 * The list is per device and only known at runtime (the plugin reads it from Govee for that
 * device), so it cannot live in config.schema.json, which is static and shared by every
 * entry in the devices array. Hence a custom UI.
 *
 * The plugin keeps each device's effect catalog in its accessory context (EffectsAccessory),
 * and Homebridge saves that with the cached accessories, so this reads the same file the
 * plugin restores from at startup. Each cached entry names the plugin it belongs to
 * (Homebridge dist/platformAccessory.js, serialize: `plugin`), and only this plugin's entries
 * are read: the predecessor homebridge-govee-gv2mqtt writes the same context shape, with the
 * same device ids, and may run alongside during a switch-over.
 */
class GoveeUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.onRequest('/effects', () => this.readCatalogs());
    this.ready();
  }

  /**
   * Accessories live in one file per bridge; a child bridge gets
   * `cachedAccessories.<username without colons>`, so every candidate file is scanned.
   */
  readCatalogs() {
    const dir = path.join(this.homebridgeStoragePath, 'accessories');
    let files;
    try {
      files = fs.readdirSync(dir).filter((f) => f.startsWith('cachedAccessories'));
    } catch {
      return { devices: [], error: 'Could not read Homebridge’s accessory cache.' };
    }

    const devices = [];
    const seen = new Set();
    // Which kinds of accessory each device has in HomeKit right now.
    const exposed = {};
    for (const file of files) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      } catch {
        continue; // a half-written or backup file; the next one may be ours
      }
      if (!Array.isArray(parsed)) {
        continue;
      }
      for (const accessory of parsed) {
        const context = accessory && accessory.plugin === PLUGIN_NAME && accessory.context;
        if (!context || !context.deviceId) {
          continue;
        }
        if (context.kind === 'light' || context.kind === 'humidifier') {
          exposed[context.deviceId] = exposed[context.deviceId] || [];
          if (!exposed[context.deviceId].includes(context.kind)) {
            exposed[context.deviceId].push(context.kind);
          }
          continue;
        }
        if (!Array.isArray(context.effectNames) || seen.has(context.deviceId)) {
          continue;
        }
        seen.add(context.deviceId);
        devices.push({
          deviceId: context.deviceId,
          // Index 0 is the synthetic "Normal Light", which is how you leave effect mode.
          effects: context.effectNames.slice(1),
        });
      }
    }
    return { devices, exposed };
  }
}

(() => new GoveeUiServer())();
