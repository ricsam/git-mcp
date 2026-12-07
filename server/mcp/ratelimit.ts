/** A small fixed-window, in-memory rate limiter (the server is a single process). */
export class RateLimiter {
  private windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Counts one hit for the key; `ok` is false once the window's budget is spent, with the seconds until it resets. */
  hit(key: string, at = Date.now()): { ok: boolean; retryAfter: number } {
    if (this.windows.size > 10_000) this.prune(at);
    let entry = this.windows.get(key);
    if (!entry || entry.resetAt <= at) {
      entry = { count: 0, resetAt: at + this.windowMs };
      this.windows.set(key, entry);
    }
    entry.count++;
    return { ok: entry.count <= this.max, retryAfter: Math.max(1, Math.ceil((entry.resetAt - at) / 1000)) };
  }

  private prune(at: number) {
    for (const [key, entry] of this.windows) if (entry.resetAt <= at) this.windows.delete(key);
    // Still huge (an address-spraying attacker): start over rather than grow without bound.
    if (this.windows.size > 50_000) this.windows.clear();
  }
}
