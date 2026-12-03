import type { Redis } from "ioredis";

export interface RateLimitRule {
  /** Requests allowed per key in each period. */
  limit: number;
  periodSeconds: number;
}

/** Counts and starts the window in one step, so a key never keeps a count without an expiry. */
const HIT_SCRIPT = `local count = redis.call("incr", KEYS[1])
if count == 1 then redis.call("pexpire", KEYS[1], ARGV[1]) end
return count`;

/**
 * Workers Rate Limiting on Valkey: a fixed window per key. `limit` answers
 * `{ success: false }` once a key used its budget in the current window.
 * When Valkey fails, it lets the request through: a limiter outage must
 * not take the API down.
 */
export class ValkeyRateLimit implements RateLimit {
  constructor(
    private readonly valkey: Redis,
    private readonly name: string,
    private readonly rule: RateLimitRule,
  ) {}

  async limit(options: RateLimitOptions): Promise<RateLimitOutcome> {
    const windowMs = this.rule.periodSeconds * 1000;
    const window = Math.floor(Date.now() / windowMs);
    const key = `ratelimit:{${this.name}}:${options.key}:${window}`;
    try {
      const count = Number(await this.valkey.eval(HIT_SCRIPT, 1, key, String(windowMs)));
      return { success: count <= this.rule.limit };
    } catch (cause) {
      console.warn(`Rate limiter ${this.name} is unavailable; allowing the request.`, cause instanceof Error ? cause.message : cause);
      return { success: true };
    }
  }
}
