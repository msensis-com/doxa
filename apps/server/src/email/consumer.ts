import type { EmailDeliveryRpc, EmailEnv, EmailQueueMessage } from "@doxahq/email";
import { Mailer, findEmailTemplate } from "@doxahq/email/mailer";
import type { BrokerConnection } from "@doxahq/platform/queue";
import { processDelivery, type ProcessDeliveryDeps } from "./process-delivery";

const SERVICE = "doxa-email";

/** The queue settings that the email Worker's consumer had. */
const EMAIL_CONSUMER = { concurrency: 10, maxRetries: 30, retryDelaySeconds: 30 } as const;

/**
 * Sends the queued email deliveries: the consumer that the `doxa-email`
 * Worker ran. Each message names a delivery; the API's `EmailDeliveryApi`
 * claims it and records the outcome.
 */
export async function startEmailConsumer(options: {
  queueName: string;
  broker: BrokerConnection;
  env: EmailEnv;
  api: () => EmailDeliveryRpc;
}) {
  const { QueueConsumer } = await import("@doxahq/platform/queue");
  return new QueueConsumer<EmailQueueMessage>(
    options.queueName,
    options.broker,
    async (batch) => {
      // A configuration error throws here, so the message retries.
      const deps = createDeps(options.env, options.api());
      for (const message of batch.messages) {
        try {
          const outcome = await processDelivery(message.body.deliveryId, deps);
          if (outcome.action === "retry") message.retry({ delaySeconds: outcome.delaySeconds });
          else message.ack();
        } catch (error) {
          log("email_delivery_error", {
            deliveryId: message.body.deliveryId,
            error: error instanceof Error ? error.name : "unknown",
          });
          message.retry();
        }
      }
    },
    EMAIL_CONSUMER,
  );
}

function createDeps(env: EmailEnv, api: EmailDeliveryRpc): ProcessDeliveryDeps {
  return { api, mailer: Mailer.fromEnv(env), findTemplate: findEmailTemplate, log };
}

function log(event: string, data: Readonly<Record<string, string | number | null>>): void {
  console.log(JSON.stringify({ service: SERVICE, event, ...data }));
}
