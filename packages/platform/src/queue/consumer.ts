import { Queue, Worker } from "bunqueue/client";
import { type BrokerConnection, toConnectionOptions } from "./connection";
import { decodeBody, type MessageEnvelope } from "./envelope";
import { jobOptions } from "./producer";

/** One delivered message, as a Cloudflare Queue consumer gets it. */
export interface QueueMessage<T> {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: T;
  /** 1 on the first delivery. */
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueBatch<T> {
  readonly queue: string;
  readonly messages: readonly QueueMessage<T>[];
  ackAll(): void;
  retryAll(options?: { delaySeconds?: number }): void;
}

export interface ConsumerOptions {
  /** Messages handled at the same time. */
  concurrency: number;
  /** Retries after the first delivery; then the message is dead. */
  maxRetries: number;
  /** Delay of a retry that names none. */
  retryDelaySeconds: number;
  /** Called with a message that used all its retries. Default: log it. */
  onDeadLetter?: (message: { queue: string; id: string; body: unknown; attempts: number; error?: string }) => void;
}

/**
 * Consumes one queue with the Cloudflare consumer contract. Each batch holds
 * one message. A message is acked when the handler acks it or returns
 * without deciding; it is retried when the handler retries it or throws.
 * A retry sends a new job with the same message id, one more attempt and the
 * delay, so the consumer, not bunqueue, owns the retry policy.
 */
export class QueueConsumer<T = unknown> {
  private readonly worker: Worker<MessageEnvelope>;
  private readonly requeue: Queue<MessageEnvelope>;

  constructor(
    readonly name: string,
    connection: BrokerConnection,
    handler: (batch: QueueBatch<T>) => Promise<void>,
    private readonly options: ConsumerOptions,
  ) {
    this.requeue = new Queue<MessageEnvelope>(name, { connection: toConnectionOptions(connection) });
    this.worker = new Worker<MessageEnvelope>(
      name,
      async (job) => {
        await this.deliver(job.data, handler);
      },
      { connection: toConnectionOptions(connection), concurrency: options.concurrency },
    );
  }

  private async deliver(envelope: MessageEnvelope, handler: (batch: QueueBatch<T>) => Promise<void>): Promise<void> {
    let decision: { kind: "ack" } | { kind: "retry"; delaySeconds?: number } | null = null;
    const message: QueueMessage<T> = {
      id: envelope.id,
      timestamp: new Date(envelope.sentAt),
      body: decodeBody<T>(envelope.body),
      attempts: envelope.attempts,
      ack: () => {
        decision ??= { kind: "ack" };
      },
      retry: (options) => {
        decision ??= { kind: "retry", delaySeconds: options?.delaySeconds };
      },
    };
    const batch: QueueBatch<T> = {
      queue: this.name,
      messages: [message],
      ackAll: () => message.ack(),
      retryAll: (options) => message.retry(options),
    };

    let error: unknown;
    try {
      await handler(batch);
    } catch (cause) {
      error = cause;
      decision ??= { kind: "retry" };
    }

    const final = decision ?? { kind: "ack" as const };
    if (final.kind === "ack") return;

    if (envelope.attempts > this.options.maxRetries) {
      const report = {
        queue: this.name,
        id: envelope.id,
        body: message.body,
        attempts: envelope.attempts,
        error: error instanceof Error ? error.message : error === undefined ? undefined : String(error),
      };
      if (this.options.onDeadLetter) this.options.onDeadLetter(report);
      else console.error(JSON.stringify({ eventType: "queue_message_dead", ...report, body: undefined }));
      return;
    }

    await this.requeue.add(
      "message",
      { ...envelope, attempts: envelope.attempts + 1 },
      jobOptions(final.delaySeconds ?? this.options.retryDelaySeconds),
    );
  }

  async close(): Promise<void> {
    await this.worker.close();
    await this.requeue.close();
  }
}
