import { type AppC, ApiError } from "../http";

interface Entry {
  count: number;
  resetAt: number;
}

/** 429 carrying the seconds the caller should wait (also sent as Retry-After when a context is given). */
export class RateLimitedError extends ApiError {
  constructor(readonly retryAfterSeconds: number) {
    super("rate_limited", "Too many attempts; try again later", { retryAfterSeconds });
  }
}

/**
 * A small in-memory fixed-window counter for abuse protection (login attempts, device-code requests, …).
 * State is per process and lost on restart, which is acceptable for throttling: it only has to make online
 * guessing impractical, and the server is a single process by design (internal-docs/architecture.md).
 *
 * Two ways to use it:
 *  - consume(key): count a request and throw 429 once the window's budget is spent;
 *  - assertAllowed(key) before the work and record(key) after a *failure* (so successes are never throttled).
 */
export class RateLimiter {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    /** Hard cap on tracked keys so an attacker cannot grow the map without bound. */
    private readonly maxKeys = 20_000,
  ) {}

  private live(key: string, at: number): Entry | undefined {
    const entry = this.entries.get(key);
    if (entry && entry.resetAt <= at) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  /** Seconds until the key may try again, or 0 when it is not blocked. Does not count. */
  blockedFor(key: string, at = Date.now()): number {
    const entry = this.live(key, at);
    return entry && entry.count >= this.limit ? Math.max(1, Math.ceil((entry.resetAt - at) / 1000)) : 0;
  }

  /** Counts one event for the key (a failure, or a request). */
  record(key: string, at = Date.now()): void {
    const entry = this.live(key, at);
    if (entry) {
      entry.count++;
      return;
    }
    if (this.entries.size >= this.maxKeys) this.sweep(at);
    // Still full of live entries: drop the oldest one rather than refusing everybody.
    if (this.entries.size >= this.maxKeys) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { count: 1, resetAt: at + this.windowMs });
  }

  /** Forgets the key (e.g. after a successful login). */
  clear(key: string): void {
    this.entries.delete(key);
  }

  /** Throws 429 while the key is over its budget; sets Retry-After on `c` when given. */
  assertAllowed(key: string, c?: AppC, at = Date.now()): void {
    const wait = this.blockedFor(key, at);
    if (wait <= 0) return;
    c?.header("Retry-After", String(wait));
    throw new RateLimitedError(wait);
  }

  /** assertAllowed + record in one step, for limiting plain request volume. */
  consume(key: string, c?: AppC, at = Date.now()): void {
    this.assertAllowed(key, c, at);
    this.record(key, at);
  }

  private sweep(at: number) {
    for (const [key, entry] of this.entries) if (entry.resetAt <= at) this.entries.delete(key);
  }
}
