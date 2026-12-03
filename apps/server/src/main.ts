import { createApiService } from "@doxahq/api/runtime/server";
import { API_ENTRYPOINTS } from "@doxahq/api/runtime/rpc-entrypoints";
import { EMAIL_QUEUE_NAME } from "@doxahq/api/runtime/queue-names";
import { MAX_REQUEST_BODY_BYTES } from "@doxahq/api/runtime/request-router";
import type { EmailEnv } from "@doxahq/email";
import { startEmailConsumer } from "./email/consumer";
import { createMcpMount } from "./mcp";

/**
 * The API service: the public API, MCP on its own host name, the internal
 * RPC of the other Doxa services, the 5-minute cron, and the email consumer.
 */
const vars = process.env;
const api = await createApiService(vars, {
  imageWorkerChildPath: Bun.resolveSync("@doxahq/api/runtime/image-worker-child", import.meta.dir),
  mcp: (apiEnv, createExecutionContext, valkey) => createMcpMount({ apiEnv, vars, valkey, createExecutionContext }),
});

const email = await startEmailConsumer({
  queueName: EMAIL_QUEUE_NAME,
  broker: api.config.broker,
  env: {
    EMAIL_PROVIDER: vars.EMAIL_PROVIDER,
    EMAIL_FROM_TRANSACTIONAL: vars.EMAIL_FROM_TRANSACTIONAL,
    EMAIL_FROM_NOTIFICATIONS: vars.EMAIL_FROM_NOTIFICATIONS,
    EMAIL_REPLY_TO: vars.EMAIL_REPLY_TO,
    SMTP_URL: vars.SMTP_URL,
  } satisfies EmailEnv,
  api: () => new API_ENTRYPOINTS.EmailDeliveryApi(api.createExecutionContext(), api.env),
});

const server = Bun.serve({
  hostname: api.config.host,
  port: api.config.port,
  maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
  // Generation streams stay open for minutes; their heartbeats keep them alive.
  idleTimeout: 255,
  fetch: (request, server) => api.handle(request, server.requestIP(request)?.address ?? null),
  error(error) {
    console.error("Unhandled request error.", error);
    return new Response("Internal server error.", { status: 500 });
  },
});
console.log(`doxa-api listening on http://${server.hostname}:${server.port}`);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: draining.`);
  await server.stop();
  await email.close();
  await api.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
