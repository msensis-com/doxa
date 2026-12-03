import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

export interface LeaseOptions {
  /** How long the lease lasts without renewal. */
  ttlMs: number;
  /** How long to wait for a held lease. 0 (the default) gives up at once. */
  waitMs?: number;
  /** Pause between tries while waiting. */
  retryMs?: number;
}

/** Deletes the key only while it still holds this holder's token. */
const RELEASE_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
/** Extends the key only while it still holds this holder's token. */
const RENEW_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

/**
 * Runs `work` while holding the lease `name`, renewed every third of its TTL,
 * and returns its result. Returns `{ acquired: false }` when another holder
 * keeps the lease past `waitMs`. If renewal finds the lease lost, `signal`
 * aborts; the work should stop at its next check.
 */
export async function withValkeyLease<T>(
  valkey: Redis,
  name: string,
  options: LeaseOptions,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const key = `lease:{${name}}`;
  const token = randomUUID();
  const deadline = Date.now() + (options.waitMs ?? 0);
  while ((await valkey.set(key, token, "PX", options.ttlMs, "NX")) !== "OK") {
    if (Date.now() >= deadline) return { acquired: false };
    await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 200));
  }

  const lost = new AbortController();
  const renewal = setInterval(() => {
    valkey
      .eval(RENEW_SCRIPT, 1, key, token, String(options.ttlMs))
      .then((renewed) => {
        if (renewed !== 1) lost.abort(new Error(`Lease "${name}" was lost.`));
      })
      .catch(() => undefined);
  }, Math.max(1, Math.floor(options.ttlMs / 3)));

  try {
    return { acquired: true, value: await work(lost.signal) };
  } finally {
    clearInterval(renewal);
    await valkey.eval(RELEASE_SCRIPT, 1, key, token).catch(() => undefined);
  }
}
