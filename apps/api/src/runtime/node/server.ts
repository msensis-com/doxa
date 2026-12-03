import { createSharedPgPoolProvider, usePgPoolProvider } from "@doxahq/db";
import { ValkeyRateLimit } from "@doxahq/platform/storage";
import type { Redis } from "ioredis";
import { createApiRequestHandler } from "../../app";
import type { Env } from "../../env";
import { handleDocsResolverRequest } from "../../http/docs-resolver";
import { DocsRepository } from "../../repositories/docs";
import { resolveDocsHost } from "../../services/docs-host-resolution";
import { BackgroundTasks } from "./background-tasks";
import { readServerConfig, type NodeServerConfig } from "./config";
import { API_CRON, createCronTick } from "./cron";
import { createDocsChatHandler } from "./docs-chat-handler";
import { createNodeEnv } from "./node-env";
import { PUBLIC_RATE_LIMITS, limitPublicRequest, type PublicRateLimiters } from "./public-rate-limit";
import { createRequestRouter, type Handler } from "./request-router";
import { createRpcHandler } from "./rpc-handler";
import { assertStrictPublicFetch } from "./strict-public-fetch";
import { createTlsAskHandler, tlsAskDepsFromEnv } from "./tls-ask";

export interface ApiServiceOptions {
  /** Mounts a handler on the MCP host name. Gets the API env and an execution context factory. */
  mcp?: (
    env: Env,
    createExecutionContext: () => ExecutionContext,
    valkey: Redis,
  ) => { host: string; fetch: Handler } | undefined;
  /** Where the image worker's child script is: the TypeScript source when Bun runs the source. */
  imageWorkerChildPath?: string;
}

/** The API service of the self-hosted stack, ready to serve. */
export interface ApiService {
  readonly config: NodeServerConfig;
  readonly env: Env;
  /** Serves one request. `peerIp` is the TCP peer's address. */
  handle(request: Request, peerIp: string | null): Promise<Response>;
  /** Process-wide background work; shutdown waits for it. */
  readonly tasks: BackgroundTasks;
  createExecutionContext(): ExecutionContext;
  /** Stops the cron schedule, waits for background work, and closes the connections. */
  close(): Promise<void>;
}

/**
 * Builds the API service: one Postgres pool for the process, the env with
 * its self-hosted bindings, the request router, the per-IP limits and the
 * 5-minute cron schedule on the broker.
 */
export async function createApiService(
  source: Record<string, string | undefined> = process.env,
  options: ApiServiceOptions = {},
): Promise<ApiService> {
  const config = readServerConfig(source);
  if (config.strictPublicFetch) await assertStrictPublicFetch();
  const pools = createSharedPgPoolProvider({ max: config.pgPoolMax });
  usePgPoolProvider(pools);

  const nodeEnv = await createNodeEnv(config, source, { imageWorkerChildPath: options.imageWorkerChildPath });
  const env = nodeEnv.env;
  const tasks = new BackgroundTasks();
  const createExecutionContext = () => tasks.createExecutionContext();

  const limiters = Object.fromEntries(
    Object.entries(PUBLIC_RATE_LIMITS).map(([name, limit]) => [
      name,
      new ValkeyRateLimit(nodeEnv.valkey, name.toLowerCase().replaceAll("_", "-"), { limit, periodSeconds: 60 }),
    ]),
  ) as PublicRateLimiters;

  const handle = createRequestRouter({
    env,
    internalKey: config.internalKey,
    api: createApiRequestHandler(),
    rpc: createRpcHandler({ env, internalKey: config.internalKey, createExecutionContext }),
    docsChat: createDocsChatHandler({ env, createExecutionContext }),
    docsResolver: (request) =>
      handleDocsResolverRequest(request, {
        resolveDocsHost: (hostname) => resolveDocsHost(env, hostname),
        resolveDocsProject: (projectId) => new DocsRepository(env).resolveByProjectId(projectId),
        resolveDocsSite: (slug) => new DocsRepository(env).resolveBySlug(slug),
      }),
    tlsAsk: createTlsAskHandler(tlsAskDepsFromEnv(env)),
    mcp: options.mcp?.(env, createExecutionContext, nodeEnv.valkey),
    limitPublic: (request) => limitPublicRequest(request, limiters),
    trustProxy: config.trustProxy,
    createExecutionContext,
  });

  // bunqueue loads only under Bun.
  const { CronSchedule } = await import("@doxahq/platform/queue");
  const tick = createCronTick({ env, tasks, withLock: nodeEnv.cronLock });
  const cron = await CronSchedule.start("doxa-api", config.broker, {
    cron: API_CRON,
    handler: async (scheduledTime) => {
      const result = await tick(scheduledTime.getTime());
      if (result !== "ran") console.info(`Cron tick ${result}.`);
    },
  });

  return {
    config,
    env,
    handle,
    tasks,
    createExecutionContext,
    async close() {
      await cron.close();
      const drained = await tasks.drain(config.shutdownGraceMs);
      if (!drained) console.warn(`${tasks.size} background tasks were still running at shutdown.`);
      await nodeEnv.close();
      await pools.close();
    },
  };
}
