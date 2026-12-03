import type { WriterSlotsNamespace, WriterSlotsRpc } from "./client";
import type { WriterSlotLease } from "./limiter";
import { WriterSlotsService, type WriterSlotLeaseStorage } from "./service";

export interface SharedWriterSlotsOptions {
  /** Where the leases live: Valkey in the worker service. */
  storage: WriterSlotLeaseStorage;
  /**
   * Runs one call alone across every worker process, as the single Durable
   * Object instance ran its calls one at a time.
   */
  withLock<T>(work: () => Promise<T>): Promise<T>;
  ceiling: number;
  now?: () => number;
}

/**
 * The account-wide writer slot pool, shared through storage. Each call loads
 * the leases, changes them and writes them back under the lock, so processes
 * never grant the same slot twice.
 */
export interface SharedWriterSlots extends WriterSlotsRpc {
  acquire(request: unknown): Promise<WriterSlotLease>;
  release(request: unknown): Promise<void>;
  renew(request: unknown): Promise<WriterSlotLease | null>;
}

export function createSharedWriterSlots(options: SharedWriterSlotsOptions): SharedWriterSlots {
  const withService = <T>(work: (service: WriterSlotsService) => Promise<T>) =>
    options.withLock(async () => work(await WriterSlotsService.load(options.storage, { ceiling: options.ceiling, now: options.now })));
  return {
    acquire: (request): Promise<WriterSlotLease> => withService((service) => service.acquire(request)),
    release: (request): Promise<void> => withService((service) => service.release(request)),
    renew: (request): Promise<WriterSlotLease | null> => withService((service) => service.renew(request)),
  };
}

/** The shared pool behind the namespace interface that `resolveWriterSlotLimiter` takes. */
export function sharedWriterSlotsNamespace(pool: WriterSlotsRpc): WriterSlotsNamespace {
  return {
    idFromName: (name) => ({ name, toString: () => name, equals: (other) => other.name === name }) as DurableObjectId,
    get: () => pool,
  };
}
