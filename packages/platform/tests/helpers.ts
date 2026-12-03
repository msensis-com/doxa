import type { BrokerConnection } from "../src/queue";

/** The broker of the integration tests, or null to skip them. */
export const brokerConnection: BrokerConnection | null = process.env.BUNQUEUE_TEST_TOKEN
  ? {
      host: process.env.BUNQUEUE_TEST_HOST ?? "127.0.0.1",
      port: Number(process.env.BUNQUEUE_TEST_PORT ?? "6789"),
      token: process.env.BUNQUEUE_TEST_TOKEN,
    }
  : null;

export const databaseUrl = process.env.DATABASE_TEST_URL;
export const valkeyUrl = process.env.VALKEY_TEST_URL;

/** Waits until `check` returns a value other than undefined, or fails after `timeoutMs`. */
export async function eventually<T>(check: () => Promise<T | undefined> | T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for a condition.");
    await Bun.sleep(50);
  }
}

export function uniqueName(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}
