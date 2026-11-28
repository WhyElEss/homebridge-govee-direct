import { EventEmitter } from 'node:events';

/**
 * The in-process channel between the HomeKit layer and the Govee bridge (docs/ADR.md, ADR-8).
 *
 * The HomeKit layer (GoveeDevice, GoveeHumidifier) came over from homebridge-govee-gv2mqtt
 * v0.12.2, where it talked to the govee2mqtt bridge over MQTT. It keeps that conversation:
 * the same channel names and payloads, but carried by this in-process bus and answered by
 * DirectBridge (src/direct-bridge.ts) through Govee's documented Platform API. No broker
 * and no network sit between the two.
 */
export interface Bus {
  subscribe(topic: string, callback?: (err: Error | null) => void): void;
  publish(topic: string, payload: string): void;
  on(event: 'message', listener: (topic: string, payload: Buffer) => void): unknown;
}

export type BusHandler = (topic: string, payload: string) => void;

/**
 * Delivers the HomeKit layer's publishes to the bridge (handle) and the bridge's reports to
 * the HomeKit layer (report -> 'message'). Every delivery is synchronous, like a callback.
 */
export class LocalBus extends EventEmitter implements Bus {
  private readonly handlers: BusHandler[] = [];

  subscribe(_topic: string, callback?: (err: Error | null) => void): void {
    callback?.(null);
  }

  /** Called by the HomeKit layer: a command or request for the bridge. */
  publish(topic: string, payload: string): void {
    for (const handler of this.handlers) {
      handler(topic, payload);
    }
  }

  /** Registers the bridge side. */
  handle(handler: BusHandler): void {
    this.handlers.push(handler);
  }

  /** Called by the bridge: a report or discovery message for the HomeKit layer. */
  report(topic: string, payload: string): void {
    this.emit('message', topic, Buffer.from(payload));
  }
}
