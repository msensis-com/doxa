import { assertStrongSecret } from "@doxahq/api-bridge";
import type { S3BucketConfig } from "@doxahq/platform/storage";
import { z } from "zod";

export interface WorkerServiceConfig {
  host: string;
  port: number;
  /** INTERNAL_SHARED_SECRET: the key of calls between the Doxa services. */
  internalKey: string;
  /** The API service, for the `InternalApi` RPC. */
  apiUrl: string;
  databaseUrl: string;
  valkeyUrl: string;
  docsBucket: S3BucketConfig;
  broker: { host: string; port: number; token: string };
  /** Generation workflow runs at the same time in this process. */
  workflowConcurrency: number;
  shutdownGraceMs: number;
}

const schema = z.object({
  HOST: z.union([z.ipv4(), z.ipv6()]).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8790),
  INTERNAL_SHARED_SECRET: z.string(),
  API_SERVICE_URL: z.url(),
  DATABASE_URL: z.string().min(1),
  VALKEY_URL: z.string().regex(/^rediss?:\/\//, "VALKEY_URL must start with redis:// or rediss://"),
  S3_ENDPOINT: z.url(),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_REGION: z.string().min(1).optional(),
  BUNQUEUE_HOST: z.string().min(1).default("127.0.0.1"),
  BUNQUEUE_PORT: z.coerce.number().int().min(1).max(65535).default(6789),
  BUNQUEUE_TOKEN: z.string().min(1),
  GENERATION_WORKFLOW_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
  SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).max(600_000).default(60_000),
});

/** The worker service's own settings. Every other variable goes to the generation code as `Env`. */
export const WORKER_SERVICE_VARIABLES: ReadonlySet<string> = new Set(Object.keys(schema.shape));

export function readWorkerServiceConfig(source: Record<string, string | undefined>): WorkerServiceConfig {
  const parsed = schema.parse(source);
  return {
    host: parsed.HOST,
    port: parsed.PORT,
    internalKey: assertStrongSecret("INTERNAL_SHARED_SECRET", parsed.INTERNAL_SHARED_SECRET),
    apiUrl: parsed.API_SERVICE_URL,
    databaseUrl: parsed.DATABASE_URL,
    valkeyUrl: parsed.VALKEY_URL,
    docsBucket: {
      endpoint: parsed.S3_ENDPOINT,
      bucket: parsed.S3_BUCKET,
      accessKeyId: parsed.S3_ACCESS_KEY_ID,
      secretAccessKey: parsed.S3_SECRET_ACCESS_KEY,
      region: parsed.S3_REGION,
    },
    broker: { host: parsed.BUNQUEUE_HOST, port: parsed.BUNQUEUE_PORT, token: parsed.BUNQUEUE_TOKEN },
    workflowConcurrency: parsed.GENERATION_WORKFLOW_CONCURRENCY,
    shutdownGraceMs: parsed.SHUTDOWN_GRACE_MS,
  };
}

/** The string variables of the generation code: everything but the service's own settings and secrets. */
export function readGenerationVars(source: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && !WORKER_SERVICE_VARIABLES.has(entry[0]),
    ),
  );
}
