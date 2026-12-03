import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Redis } from "ioredis";
import { ValkeyRateLimit, createValkeyStateStore, withValkeyLease } from "../src/storage";
import { uniqueName, valkeyUrl } from "./helpers";

describe.skipIf(!valkeyUrl)("withValkeyLease", () => {
  let valkey: Redis;
  beforeAll(() => {
    valkey = new Redis(valkeyUrl ?? "");
  });
  afterAll(async () => {
    await valkey.quit();
  });

  it("lets one holder in at a time and frees the lease when the work ends", async () => {
    const name = uniqueName("lease");
    let release!: () => void;
    const holding = withValkeyLease(valkey, name, { ttlMs: 2000 }, () => new Promise<string>((resolve) => {
      release = () => resolve("first");
    }));
    await Bun.sleep(50);

    expect(await withValkeyLease(valkey, name, { ttlMs: 2000 }, async () => "second")).toEqual({ acquired: false });
    release();
    expect(await holding).toEqual({ acquired: true, value: "first" });
    expect(await withValkeyLease(valkey, name, { ttlMs: 2000 }, async () => "third")).toEqual({
      acquired: true,
      value: "third",
    });
  });

  it("waits for a held lease when asked to", async () => {
    const name = uniqueName("lease-wait");
    const first = withValkeyLease(valkey, name, { ttlMs: 2000 }, () => Bun.sleep(300).then(() => 1));
    await Bun.sleep(20);
    const second = await withValkeyLease(valkey, name, { ttlMs: 2000, waitMs: 2000, retryMs: 50 }, async () => 2);
    expect(await first).toEqual({ acquired: true, value: 1 });
    expect(second).toEqual({ acquired: true, value: 2 });
  });

  it("renews a lease that outlives its TTL", async () => {
    const name = uniqueName("lease-renew");
    const long = withValkeyLease(valkey, name, { ttlMs: 300 }, (signal) => Bun.sleep(900).then(() => signal.aborted));
    await Bun.sleep(600);
    expect(await withValkeyLease(valkey, name, { ttlMs: 300 }, async () => "stolen")).toEqual({ acquired: false });
    expect(await long).toEqual({ acquired: true, value: false });
  });
});

describe.skipIf(!valkeyUrl)("createValkeyStateStore", () => {
  it("stores, reads and deletes JSON values", async () => {
    const valkey = new Redis(valkeyUrl ?? "");
    try {
      const store = createValkeyStateStore(valkey, uniqueName("state"));
      expect(await store.get("leases")).toBeUndefined();
      await store.put("leases", [{ id: "a", expiresAt: 1 }]);
      expect(await store.get("leases")).toEqual([{ id: "a", expiresAt: 1 }]);
      expect(await store.delete("leases")).toBe(true);
      expect(await store.get("leases")).toBeUndefined();
    } finally {
      await valkey.quit();
    }
  });
});

describe.skipIf(!valkeyUrl)("ValkeyRateLimit", () => {
  it("allows the budget of a window, then refuses, per key", async () => {
    const valkey = new Redis(valkeyUrl ?? "");
    try {
      const limiter = new ValkeyRateLimit(valkey, uniqueName("limit"), { limit: 2, periodSeconds: 60 });
      const results = [];
      for (let i = 0; i < 3; i += 1) results.push((await limiter.limit({ key: "1.2.3.4" })).success);
      expect(results).toEqual([true, true, false]);
      expect((await limiter.limit({ key: "5.6.7.8" })).success).toBe(true);
    } finally {
      await valkey.quit();
    }
  });
});
