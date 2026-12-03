import type { GenerateJobMessage, InternalApiRpc } from "@doxahq/contracts";
import { QUEUE_NAMES, createRpcClient, serveBridgeRequest } from "@doxahq/api-bridge";
import { CronSchedule, QueueConsumer } from "@doxahq/platform/queue";
import { S3R2Bucket, createS3Client, createValkeyStateStore, ensureBucket, withValkeyLease } from "@doxahq/platform/storage";
import { DurableWorkflow } from "@doxahq/platform/workflow";
import { Redis } from "ioredis";
import pg from "pg";
import worker, { runGenerationWorkflow, type Env } from "../index";
import { createSharedWriterSlots, sharedWriterSlotsNamespace } from "../writer-slots";
import { parseAccountWriterSlots } from "../writer-slots/config";
import { readGenerationVars, readWorkerServiceConfig } from "./config";

/**
 * The worker service: the generation queue consumer, the durable generation
 * workflow, the 5-minute watchdog, and the agent containers.
 */
const source = process.env;
const config = readWorkerServiceConfig(source);
const vars = readGenerationVars(source);

const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.workflowConcurrency + 2 });
const valkey = new Redis(config.valkeyUrl, { maxRetriesPerRequest: 3 });
const s3 = createS3Client(config.docsBucket);
await ensureBucket(s3, config.docsBucket.bucket);

const workflow = new DurableWorkflow<GenerateJobMessage, unknown>("doxa-generation", {
  pool,
  connection: config.broker,
  concurrency: config.workflowConcurrency,
});

const leaseStore = createValkeyStateStore(valkey, "writer-slots");
const writerSlots = createSharedWriterSlots({
  storage: { get: (key) => leaseStore.get(key), put: (key, value) => leaseStore.put(key, value) },
  ceiling: parseAccountWriterSlots(vars.DOXA_ACCOUNT_WRITER_SLOTS),
  withLock: async (work) => {
    const result = await withValkeyLease(valkey, "writer-slots", { ttlMs: 10_000, waitMs: 10_000, retryMs: 25 }, () => work());
    if (!result.acquired) throw new Error("The writer slot pool is busy.");
    return result.value;
  },
});

const env = {
  ...vars,
  API: createRpcClient<InternalApiRpc>({ baseUrl: config.apiUrl, key: config.internalKey, entrypoint: "InternalApi" }),
  DOCS_BUCKET: new S3R2Bucket(s3, config.docsBucket.bucket),
  GENERATION_WORKFLOW: workflow,
  WRITER_SLOTS: sharedWriterSlotsNamespace(writerSlots),
} as Env;

await workflow.start(runGenerationWorkflow(env));

const consumer = new QueueConsumer<GenerateJobMessage>(
  QUEUE_NAMES.generation,
  config.broker,
  (batch) => worker.queue(batch, env),
  // The settings of the Cloudflare consumer: one job at a time per slot, 5 retries a minute apart.
  { concurrency: 5, maxRetries: 5, retryDelaySeconds: 60 },
);

const cron = await CronSchedule.start("doxa-agent-worker", config.broker, {
  cron: "*/5 * * * *",
  handler: () => worker.scheduled(env),
});

const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  idleTimeout: 255,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return Response.json({ ok: true, service: "doxa-worker" });
    const bridged = await serveBridgeRequest(request, {
      key: config.internalKey,
      fetches: env.AGENT_CONTAINER ? { AGENT_CONTAINER: env.AGENT_CONTAINER } : {},
    });
    return bridged ?? new Response("Not found.", { status: 404 });
  },
});
console.log(`doxa-worker listening on http://${server.hostname}:${server.port}`);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: draining.`);
  await server.stop();
  await Promise.allSettled([cron.close(), consumer.close()]);
  await Promise.race([workflow.close(), Bun.sleep(config.shutdownGraceMs)]);
  await Promise.allSettled([valkey.quit(), pool.end(), Promise.resolve(s3.destroy())]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
