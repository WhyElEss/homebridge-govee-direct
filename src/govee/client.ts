import { randomUUID } from 'node:crypto';

import { BucketMap, type Clock, GOVEE_LIMITS, realClock, TokenBucket } from './rate-limiter.js';
import type { Capability, CapabilityState, ControlCapability, DeviceRef, GoveeDevice } from './types.js';

export const GOVEE_API_BASE = 'https://openapi.api.govee.com/router/api/v1';

/**
 * How long one request may take before it is abandoned. Govee documents no value;
 * this is our choice (docs/ADR.md, ADR-7).
 */
export const REQUEST_TIMEOUT_MS = 15_000;

/** The HTTP layer answered with a non-2xx status (401 for a bad key, measured 2026-11-27). */
export class GoveeHttpError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`${path}: HTTP ${status}${body ? `: ${body.slice(0, 200)}` : ''}`);
    this.name = 'GoveeHttpError';
  }
}

/**
 * HTTP succeeded but the body's own `code` is not 200. Measured 2026-11-27: Govee answers
 * HTTP 200 with `{"code":400,"msg":"devices not exist"}` for an unknown device and
 * `{"code":400,"msg":"devices not support this instance"}` for scenes on a device without them.
 */
export class GoveeApiError extends Error {
  constructor(
    readonly path: string,
    readonly code: number,
    readonly apiMessage: string,
  ) {
    super(`${path}: Govee code ${code}: ${apiMessage}`);
    this.name = 'GoveeApiError';
  }
}

/** HTTP 429, or a body `code` of 429: Govee's "too many request, request limits". */
export class GoveeRateLimitError extends Error {
  constructor(readonly path: string) {
    super(`${path}: Govee request limit reached (429)`);
    this.name = 'GoveeRateLimitError';
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface GoveeClientOptions {
  apiKey: string;
  fetch?: FetchLike;
  clock?: Clock;
  baseUrl?: string;
  timeoutMs?: number;
}

interface Envelope {
  code?: number;
  msg?: string;
  message?: string;
}

/**
 * The five documented Platform API requests, each behind the published rate limit that
 * applies to it. A request waits for its turn rather than failing; a 429 is thrown as
 * GoveeRateLimitError and never retried here.
 */
export class GoveeClient {
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  private readonly devicesBucket: TokenBucket;
  private readonly controlAccountBucket: TokenBucket;
  private readonly controlDeviceBuckets: BucketMap;
  private readonly stateBuckets: BucketMap;
  private readonly scenesBuckets: BucketMap;

  constructor(options: GoveeClientOptions) {
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.baseUrl = options.baseUrl ?? GOVEE_API_BASE;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const clock = options.clock ?? realClock;
    this.devicesBucket = new TokenBucket(GOVEE_LIMITS.devicesPerAccount, clock);
    this.controlAccountBucket = new TokenBucket(GOVEE_LIMITS.controlPerAccount, clock);
    this.controlDeviceBuckets = new BucketMap(GOVEE_LIMITS.controlPerDevice, clock);
    this.stateBuckets = new BucketMap(GOVEE_LIMITS.statePerDevice, clock);
    this.scenesBuckets = new BucketMap(GOVEE_LIMITS.scenesPerDevice, clock);
  }

  /** GET /user/devices: the account's devices and each one's capability list. */
  async getDevices(): Promise<GoveeDevice[]> {
    await this.devicesBucket.acquire();
    const body = await this.request<Envelope & { data?: GoveeDevice[] }>('GET', '/user/devices');
    return body.data ?? [];
  }

  /** POST /device/state: the device's current capability values. */
  async getState(ref: DeviceRef): Promise<CapabilityState[]> {
    await this.stateBuckets.get(ref.device).acquire();
    const body = await this.request<Envelope & { payload?: { capabilities?: CapabilityState[] } }>(
      'POST', '/device/state', { requestId: randomUUID(), payload: { sku: ref.sku, device: ref.device } });
    return body.payload?.capabilities ?? [];
  }

  /** POST /device/control: sets one capability. Govee documents no response body. */
  async control(ref: DeviceRef, capability: ControlCapability): Promise<unknown> {
    await this.controlDeviceBuckets.get(ref.device).acquire();
    await this.controlAccountBucket.acquire();
    return this.request<Envelope>('POST', '/device/control', {
      requestId: randomUUID(),
      payload: { sku: ref.sku, device: ref.device, capability },
    });
  }

  /** POST /device/scenes: the device's dynamic light scenes. */
  async getScenes(ref: DeviceRef): Promise<Capability[]> {
    await this.scenesBuckets.get(ref.device).acquire();
    return this.sceneRequest('/device/scenes', ref);
  }

  /**
   * POST /device/diy-scenes: the device's DIY scenes. Govee's limit table does not list
   * this endpoint, so no client-side limit is applied to it.
   */
  async getDiyScenes(ref: DeviceRef): Promise<Capability[]> {
    return this.sceneRequest('/device/diy-scenes', ref);
  }

  private async sceneRequest(path: string, ref: DeviceRef): Promise<Capability[]> {
    const body = await this.request<Envelope & { payload?: { capabilities?: Capability[] } }>(
      'POST', path, { requestId: randomUUID(), payload: { sku: ref.sku, device: ref.device } });
    return body.payload?.capabilities ?? [];
  }

  private async request<T extends Envelope>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Govee-API-Key': this.apiKey,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    if (response.status === 429) {
      throw new GoveeRateLimitError(path);
    }
    if (!response.ok) {
      throw new GoveeHttpError(path, response.status, text);
    }
    let parsed: T;
    try {
      parsed = JSON.parse(text) as T;
    } catch {
      throw new GoveeHttpError(path, response.status, `unparseable body: ${text}`);
    }
    if (parsed.code === 429) {
      throw new GoveeRateLimitError(path);
    }
    if (parsed.code !== undefined && parsed.code !== 200) {
      throw new GoveeApiError(path, parsed.code, parsed.msg ?? parsed.message ?? '');
    }
    return parsed;
  }
}
