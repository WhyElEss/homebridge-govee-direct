import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

/**
 * Homebridge dynamic platform for Govee devices on the official Developer Platform API.
 *
 * Structure follows homebridge-plugin-template (src/platform.ts): cached accessories are
 * collected in configureAccessory(), and devices are discovered only after Homebridge
 * fires `didFinishLaunching`, so accessories already restored from the cache are never
 * registered twice.
 */
export class GoveeDirectPlatform implements DynamicPlatformPlugin {
  /** Accessories restored from the Homebridge cache, by UUID. */
  public readonly accessories: Map<string, PlatformAccessory> = new Map();

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.api.on('didFinishLaunching', () => {
      try {
        this.start();
      } catch (err) {
        // Verified Plugins requirement: the plugin catches and logs its own errors.
        this.log.error('Failed to start:', err instanceof Error ? err.message : String(err));
      }
    });
  }

  /**
   * Called by Homebridge for every accessory it restores from its cache at startup.
   */
  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
  }

  private start(): void {
    const apiKey = typeof this.config.apiKey === 'string' ? this.config.apiKey.trim() : '';
    if (!apiKey) {
      // Verified Plugins requirement: the plugin must not start unless it is configured.
      this.log.warn('No Govee API key configured; the plugin is not starting.');
      return;
    }
    this.log.info(`Configured; ${this.accessories.size} cached accessor${this.accessories.size === 1 ? 'y' : 'ies'}. `
      + 'Device discovery is not implemented yet.');
  }
}
