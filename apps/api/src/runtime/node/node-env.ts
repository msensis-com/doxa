import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import type { Env } from "../../env";
import type { GenerateJobMessage } from "@doxahq/contracts";
import type { EmailQueueMessage } from "@doxahq/email";
import { S3R2Bucket, ValkeyKvNamespace, createS3Client, ensureBucket } from "@doxahq/platform/storage";
import { BridgeClient, createServiceBindings } from "./bindings/bridge-bindings";
import { createValkeyCronLock } from "./cron-lease";
import type { WithCronLock } from "./cron";
import { ProcessImageWorker } from "./image-processing/process-image-worker";
import { modelTokenBrokerFromVars } from "./model-access/model-token-broker-from-vars";
import { billingConfigFor } from "../../services/billing/config";
import { createNodeBillingPayments } from "./billing";
import { createNodeProductAnalytics } from "./product-analytics";
import { readApiVars, type NodeServerConfig } from "./config";
import { EMAIL_QUEUE_NAME, GENERATION_QUEUE_NAME } from "./queue-names";

/** The API env on Node, and what must close at shutdown. */
export interface NodeEnv {
  env: Env;
  /** The process's Valkey connection: KV, the cron lock and the rate limits share it. */
  valkey: Redis;
  /** The cron lock, a lease in the same Valkey. */
  cronLock: WithCronLock;
  close(): Promise<void>;
}

/**
 * Builds the `Env` that the API code expects, with Node bindings:
 *
 *   DOCS_BUCKET         S3 (Silo)
 *   AUTH_KV, OAUTH_KV   Valkey
 *   queues              bunqueue producers
 *   services            the docs and worker services, over the internal bridge protocol
 *   MODEL_TOKEN_BROKER  Anthropic tokens from the task role, when federation is set up
 *   IMAGE_COMPRESSOR    sharp, in child processes
 *   SVG_CLEANER         the SVG cleaning, in the same child processes
 *   BILLING_PAYMENTS    Checkout, Portal, invoices, webhooks and billing jobs
 *   PRODUCT_ANALYTICS   PostHog, when POSTHOG_KEY is set
 *
 * `vars` holds the string variables, as the Worker gets them.
 */
export async function createNodeEnv(
  config: NodeServerConfig,
  vars: Record<string, unknown>,
  options: { imageWorkerChildPath?: string } = {},
): Promise<NodeEnv> {
  const apiVars = readApiVars(vars);
  // Billing spec 6.3: read once at start-up; a wrong value or a missing
  // provider secret fails start-up with BillingConfigurationError.
  const billingPayments = createNodeBillingPayments({ config: billingConfigFor(apiVars) });
  const productAnalytics = createNodeProductAnalytics(apiVars);
  const valkey = new Redis(config.valkeyUrl, {
    // Fail a command after a few reconnect attempts instead of queueing it forever.
    maxRetriesPerRequest: 3,
    enableAutoPipelining: true,
  });
  valkey.on("error", (cause) => {
    console.error("Valkey connection error.", cause);
  });

  const s3 = createS3Client(config.docsBucket);
  await ensureBucket(s3, config.docsBucket.bucket);
  // bunqueue loads only under Bun, so tests that build an env on Node never import it.
  const { QueueProducer } = await import("@doxahq/platform/queue");
  const generationQueue = new QueueProducer<GenerateJobMessage>(GENERATION_QUEUE_NAME, config.broker);
  const emailQueue = new QueueProducer<EmailQueueMessage>(EMAIL_QUEUE_NAME, config.broker);
  const serviceClient = (target: NodeServerConfig["docsService"]) =>
    target ? new BridgeClient({ baseUrl: target.baseUrl, key: config.internalKey }) : null;
  const modelTokenBroker = modelTokenBrokerFromVars(vars);
  const imageWorker = new ProcessImageWorker({
    // The build writes this file next to server.mjs.
    childPath: options.imageWorkerChildPath ?? fileURLToPath(new URL("./image-worker-child.mjs", import.meta.url)),
  });

  const env: Env = {
    ...apiVars,
    BILLING_PAYMENTS: billingPayments,
    ...(productAnalytics.binding ? { PRODUCT_ANALYTICS: productAnalytics.binding } : {}),
    DOCS_BUCKET: new S3R2Bucket(s3, config.docsBucket.bucket),
    AUTH_KV: new ValkeyKvNamespace(valkey, "auth"),
    OAUTH_KV: new ValkeyKvNamespace(valkey, "oauth"),
    GENERATION_QUEUE: generationQueue,
    EMAIL_QUEUE: emailQueue,
    ...createServiceBindings({ docs: serviceClient(config.docsService), worker: serviceClient(config.workerService) }),
    IMAGE_COMPRESSOR: imageWorker,
    SVG_CLEANER: imageWorker,
    ...(modelTokenBroker ? { MODEL_TOKEN_BROKER: modelTokenBroker } : {}),
  };

  return {
    env,
    valkey,
    cronLock: createValkeyCronLock(valkey),
    async close() {
      await Promise.allSettled([
        valkey.quit(),
        generationQueue.close(),
        emailQueue.close(),
        Promise.resolve(s3.destroy()),
        productAnalytics.close(),
      ]);
    },
  };
}
