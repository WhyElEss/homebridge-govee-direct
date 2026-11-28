/**
 * Client-side enforcement of Govee's published request limits (docs/ADR.md, ADR-3).
 *
 * Govee documents each limit as `rpu` (requests per unit) and `burst`. They are applied
 * here as a token bucket: up to `burst` requests may go at once, and capacity comes back
 * at `rpu` per unit. The documented "Equivalent" column (e.g. 12/second -> 720 req/min)
 * matches that reading: it is rpu x 60 for a per-second limit.
 */

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface BucketSpec {
  /** Requests per unit (Govee's `rpu`). */
  rate: number;
  /** Unit length in milliseconds (1000 for "Second", 60000 for "Minute"). */
  unitMs: number;
  /** Bucket size (Govee's `burst`). */
  burst: number;
}

export class TokenBucket {
  private tokens: number;
  private updatedAt: number;
  /** Waiters are served strictly in arrival order. */
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly spec: BucketSpec,
    private readonly clock: Clock = realClock,
  ) {
    this.tokens = spec.burst;
    this.updatedAt = clock.now();
  }

  /** Resolves once a request may be sent; requests are admitted in the order they asked. */
  acquire(): Promise<void> {
    const turn = this.tail.then(() => this.take());
    this.tail = turn.catch(() => undefined);
    return turn;
  }

  /** Tokens available right now (for tests and diagnostics). */
  available(): number {
    this.refill();
    return this.tokens;
  }

  private refill(): void {
    const now = this.clock.now();
    const elapsed = now - this.updatedAt;
    if (elapsed > 0) {
      this.tokens = Math.min(this.spec.burst, this.tokens + (elapsed * this.spec.rate) / this.spec.unitMs);
      this.updatedAt = now;
    }
  }

  private async take(): Promise<void> {
    for (;;) {
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const waitMs = Math.ceil(((1 - this.tokens) * this.spec.unitMs) / this.spec.rate);
      await this.clock.sleep(waitMs);
    }
  }
}

/** The limits from the table under the 429 note on Govee's API reference pages. */
export const GOVEE_LIMITS = {
  devicesPerAccount: { rate: 30, unitMs: 60_000, burst: 30 },
  controlPerAccount: { rate: 12, unitMs: 1_000, burst: 80 },
  controlPerDevice: { rate: 2, unitMs: 1_000, burst: 6 },
  statePerDevice: { rate: 30, unitMs: 60_000, burst: 30 },
  scenesPerDevice: { rate: 30, unitMs: 60_000, burst: 30 },
} as const satisfies Record<string, BucketSpec>;

/** One bucket per key (a device id), created on first use. */
export class BucketMap {
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(
    private readonly spec: BucketSpec,
    private readonly clock: Clock = realClock,
  ) {}

  get(key: string): TokenBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new TokenBucket(this.spec, this.clock);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }
}
