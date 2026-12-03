import { assertStrongSecret } from "@doxahq/api-bridge";
import { z } from "zod";
import type { S3BucketConfig } from "@doxahq/platform/storage";
import type { Env } from "../../env";

/** Env keys that hold bindings. Everything else in `Env` is a string variable. */
export type BindingName =
  | "DOCS_BUCKET"
  | "AUTH_KV"
  | "OAUTH_KV"
  | "GENERATION_QUEUE"
  | "EMAIL_QUEUE"
  | "DOCS_CACHE_INVALIDATOR"
  | "PRERENDER_QUEUE"
  | "AGENT_CONTAINER"
  | "MODEL_TOKEN_BROKER"
  | "HYPERDRIVE"
  | "HYPERDRIVE_CACHE_DISABLED"
  | "BILLING_PAYMENTS"
  | "PRODUCT_ANALYTICS";

/** The string variables of the API, as the Worker gets them from wrangler.json and secrets. */
export type ApiVars = Omit<Env, BindingName>;

const requiredString = z.string().trim().min(1);

/**
 * Required variables and the ones with a closed set of values. Every other
 * variable passes through as a string, as Workers pass `vars`.
 */
const apiVarsSchema = z
  .object({
    BETTER_AUTH_SECRET: requiredString,
    BETTER_AUTH_URL: z.url(),
    // The only CORS origin with credentials. Without it the API refuses every
    // cross-origin call, so the origin refuses to start instead (SEC-020).
    WEB_ORIGIN: z.url(),
    GOOGLE_CLIENT_ID: requiredString,
    GOOGLE_CLIENT_SECRET: requiredString,
    GITHUB_CLIENT_ID: requiredString,
    GITHUB_CLIENT_SECRET: requiredString,
    DATABASE_URL: requiredString,
    GENERATION_MODE: z.enum(["starter-dev", "container-inline", "queue"]).optional(),
    DOXA_GENERATION_PROFILE: z.enum(["fast-mvp", "full-prod"]).optional(),
    DOXA_RUNTIME_ENVIRONMENT: z.enum(["development", "production"]).optional(),
  })
  .catchall(z.string());

export interface ServiceTarget {
  /** Base URL of the service on the internal network, for example http://docs:8790. */
  baseUrl: string;
}

export interface NodeServerConfig {
  /** Address to listen on. 0.0.0.0 in a container; the reverse proxy is the only public client. */
  host: string;
  port: number;
  /** The key of internal calls between the Doxa services (INTERNAL_SHARED_SECRET). */
  internalKey: string;
  valkeyUrl: string;
  docsBucket: S3BucketConfig;
  broker: { host: string; port: number; token: string };
  /** The docs service: cache invalidation, warm status and prerendering. */
  docsService?: ServiceTarget;
  /** The worker service: the agent container of inline generation and container control. */
  workerService?: ServiceTarget;
  /**
   * Trust X-Forwarded-For and X-Forwarded-Proto/Host from the reverse proxy.
   * Only true when the API port is reachable from the proxy alone.
   */
  trustProxy: boolean;
  pgPoolMax: number;
  /** How long shutdown waits for open requests and background tasks. */
  shutdownGraceMs: number;
  /** Refuse fetches to non-public addresses. Off in local development. */
  strictPublicFetch: boolean;
}

const serverSchema = z.object({
  HOST: z.union([z.ipv4(), z.ipv6()]).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8786),
  INTERNAL_SHARED_SECRET: z.string(),
  VALKEY_URL: z.string().regex(/^rediss?:\/\//, "VALKEY_URL must start with redis:// or rediss://"),
  S3_ENDPOINT: z.url(),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_REGION: z.string().min(1).optional(),
  BUNQUEUE_HOST: z.string().min(1).default("127.0.0.1"),
  BUNQUEUE_PORT: z.coerce.number().int().min(1).max(65535).default(6789),
  BUNQUEUE_TOKEN: z.string().min(1),
  DOCS_SERVICE_URL: z.url().optional(),
  WORKER_SERVICE_URL: z.url().optional(),
  TRUST_PROXY: z.enum(["true", "false"]).default("false"),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(100).default(20),
  SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).max(115_000).default(110_000),
  STRICT_PUBLIC_FETCH: z.enum(["true", "false"]).default("true"),
  STRICT_PUBLIC_FETCH_ALLOW: z.string().optional(),
});

/** Reads and checks the server settings. A missing or weak setting fails start-up. */
export function readServerConfig(source: Record<string, string | undefined>): NodeServerConfig {
  const parsed = serverSchema.parse(source);
  return {
    host: parsed.HOST,
    port: parsed.PORT,
    internalKey: assertStrongSecret("INTERNAL_SHARED_SECRET", parsed.INTERNAL_SHARED_SECRET),
    valkeyUrl: parsed.VALKEY_URL,
    docsBucket: {
      endpoint: parsed.S3_ENDPOINT,
      bucket: parsed.S3_BUCKET,
      accessKeyId: parsed.S3_ACCESS_KEY_ID,
      secretAccessKey: parsed.S3_SECRET_ACCESS_KEY,
      region: parsed.S3_REGION,
    },
    broker: { host: parsed.BUNQUEUE_HOST, port: parsed.BUNQUEUE_PORT, token: parsed.BUNQUEUE_TOKEN },
    docsService: parsed.DOCS_SERVICE_URL ? { baseUrl: parsed.DOCS_SERVICE_URL } : undefined,
    workerService: parsed.WORKER_SERVICE_URL ? { baseUrl: parsed.WORKER_SERVICE_URL } : undefined,
    trustProxy: parsed.TRUST_PROXY === "true",
    pgPoolMax: parsed.PG_POOL_MAX,
    shutdownGraceMs: parsed.SHUTDOWN_GRACE_MS,
    strictPublicFetch: parsed.STRICT_PUBLIC_FETCH === "true",
  };
}

/**
 * Reads the API variables. Strings only: bindings come from the runtime.
 * The server's own settings (the shared key, S3, Valkey and broker
 * credentials) stay out: the API code gets only its own variables.
 */
export function readApiVars(source: Record<string, unknown>): ApiVars {
  const vars = apiVarsSchema.parse(
    Object.fromEntries(
      Object.entries(source).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string" && !isServerOnlyVariable(entry[0]),
      ),
    ),
  );
  assertNoDevelopmentFlags(vars);
  return vars;
}

/**
 * Development switches that weaken a check. Each guard also checks the
 * request origin today, but production must not depend on that one layer
 * (SEC-035).
 */
const DEVELOPMENT_FLAGS: ReadonlyArray<readonly [string, (value: string) => boolean]> = [
  ["LOCAL_DEV_USER_ID", (value) => value.trim().length > 0],
  ["LOCAL_GITHUB_TOKEN", (value) => value.trim().length > 0],
  ["ALLOW_INTERNAL_HTTP", (value) => value === "true"],
  ["DEV_ADMIN_ENABLED", (value) => value === "true"],
  ["ALLOW_INSECURE_GITHUB_WEBHOOKS", (value) => value === "true"],
];

/**
 * A production origin (NODE_ENV=production, as the image and Terraform set)
 * refuses to start with a development switch on. A local container run that
 * needs one sets DOXA_RUNTIME_ENVIRONMENT=development.
 */
function assertNoDevelopmentFlags(vars: Record<string, string | undefined>): void {
  if (vars.NODE_ENV !== "production" || vars.DOXA_RUNTIME_ENVIRONMENT === "development") return;
  const enabled = DEVELOPMENT_FLAGS.filter(([name, isOn]) => {
    const value = vars[name];
    return value !== undefined && isOn(value);
  }).map(([name]) => name);
  if (enabled.length > 0) {
    throw new Error(`Development flags are not allowed in production: ${enabled.join(", ")}.`);
  }
}

const SERVER_ONLY_VARIABLES: ReadonlySet<string> = new Set(Object.keys(serverSchema.shape));

function isServerOnlyVariable(name: string): boolean {
  return SERVER_ONLY_VARIABLES.has(name);
}
