import type { Env } from "@doxahq/api/env";
import { API_ENTRYPOINTS } from "@doxahq/api/runtime/rpc-entrypoints";
import mcpWorker from "@doxahq/mcp";
import type { McpEnv } from "@doxahq/mcp/env";
import { ValkeyRateLimit } from "@doxahq/platform/storage";
import type { Redis } from "ioredis";

/** The MCP limits that the Worker's rate-limit bindings had: requests per minute. */
const MCP_LIMITS = {
  MCP_READ_LIMITER: 600,
  MCP_WRITE_LIMITER: 120,
  MCP_EXPENSIVE_LIMITER: 20,
  MCP_IP_LIMITER: 6000,
} as const;

/**
 * The MCP server inside the API process, on the host of `MCP_RESOURCE_URL`.
 * Its service bindings to the API become instances of the API entrypoints,
 * one for each request, as workerd made one for each call.
 */
export function createMcpMount(options: {
  apiEnv: Env;
  vars: Record<string, string | undefined>;
  valkey: Redis;
  createExecutionContext: () => ExecutionContext;
}): { host: string; fetch: (request: Request) => Promise<Response> } | undefined {
  const { apiEnv, vars, valkey } = options;
  const resourceUrl = vars.MCP_RESOURCE_URL ?? apiEnv.MCP_RESOURCE_URL;
  const issuer = vars.OAUTH_ISSUER ?? apiEnv.OAUTH_ISSUER;
  if (!resourceUrl || !issuer) return undefined;

  const limiters = Object.fromEntries(
    Object.entries(MCP_LIMITS).map(([name, limit]) => [
      name,
      new ValkeyRateLimit(valkey, name.toLowerCase().replaceAll("_", "-"), { limit, periodSeconds: 60 }),
    ]),
  ) as unknown as Record<keyof typeof MCP_LIMITS, RateLimit>;
  const stringVars = Object.fromEntries(
    Object.entries(vars).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );

  return {
    host: new URL(resourceUrl).host,
    async fetch(request) {
      const ctx = options.createExecutionContext();
      const env: McpEnv = {
        ...stringVars,
        ...limiters,
        AUTH_SERVER: new API_ENTRYPOINTS.OAuthTokenValidator(ctx, apiEnv),
        PLATFORM_ACTIONS: new API_ENTRYPOINTS.AgentActionsApi(ctx, apiEnv),
        DOCS_BUCKET: apiEnv.DOCS_BUCKET,
        DATABASE_URL: apiEnv.DATABASE_URL,
        MCP_RESOURCE_URL: resourceUrl,
        OAUTH_ISSUER: issuer,
      };
      return mcpWorker.fetch!(request as Parameters<NonNullable<typeof mcpWorker.fetch>>[0], env, ctx);
    },
  };
}
