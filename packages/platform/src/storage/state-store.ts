import type { Redis } from "ioredis";

/**
 * Durable JSON state under one name, as a Durable Object's storage gave it:
 * `get` returns undefined for a missing key. Values must survive JSON.
 */
export interface StateStore {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
}

const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/**
 * A `StateStore` on Valkey. It gives no isolation between callers: a caller
 * that reads, changes and writes a value must run alone, for example under
 * `withValkeyLease` or in the one process that owns the state.
 */
export function createValkeyStateStore(valkey: Redis, name: string): StateStore {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`State store name "${name}" must be lowercase letters, digits and dashes.`);
  }
  const keyOf = (key: string) => `state:{${name}}:${key}`;
  return {
    async get(key) {
      const text = await valkey.get(keyOf(key));
      return text === null ? undefined : JSON.parse(text);
    },
    async put(key, value) {
      await valkey.set(keyOf(key), JSON.stringify(value));
    },
    async delete(key) {
      return (await valkey.del(keyOf(key))) > 0;
    },
  };
}
