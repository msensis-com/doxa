import { randomUUID } from "node:crypto";
import { Queue } from "bunqueue/client";
import { type BrokerConnection, toConnectionOptions } from "./connection";
import { encodeBody, type MessageEnvelope } from "./envelope";

export interface SendOptions {
  delaySeconds?: number;
}

export interface BatchMessage<T> {
  body: T;
  delaySeconds?: number;
}

/**
 * Sends messages to one queue. It has the `send` and `sendBatch` methods of a
 * Cloudflare Queue producer, so code written for a queue binding keeps working.
 */
export class QueueProducer<T = unknown> {
  private readonly queue: Queue<MessageEnvelope>;

  constructor(
    readonly name: string,
    connection: BrokerConnection,
  ) {
    this.queue = new Queue<MessageEnvelope>(name, { connection: toConnectionOptions(connection) });
  }

  async send(body: T, options: SendOptions = {}): Promise<void> {
    await this.queue.add("message", envelopeOf(body), jobOptions(options.delaySeconds));
  }

  async sendBatch(messages: Iterable<BatchMessage<T>>, options: SendOptions = {}): Promise<void> {
    await Promise.all(
      [...messages].map((message) =>
        this.queue.add("message", envelopeOf(message.body), jobOptions(message.delaySeconds ?? options.delaySeconds)),
      ),
    );
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

function envelopeOf(body: unknown): MessageEnvelope {
  return { id: randomUUID(), body: encodeBody(body), attempts: 1, sentAt: Date.now() };
}

/**
 * One try per job: the consumer handles retries itself. bunqueue's own retry
 * only redelivers a job whose worker stopped while running it.
 */
export function jobOptions(delaySeconds: number | undefined) {
  return {
    attempts: 1,
    delay: delaySeconds && delaySeconds > 0 ? Math.round(delaySeconds * 1000) : undefined,
    removeOnComplete: true,
  };
}
