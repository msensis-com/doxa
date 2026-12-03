import { afterEach, describe, expect, it } from "bun:test";
import { CronSchedule, QueueConsumer, QueueProducer, type QueueMessage } from "../src/queue";
import { brokerConnection, eventually, uniqueName } from "./helpers";

const connection = brokerConnection!;
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

function open<T>(name: string, handler: (message: QueueMessage<T>) => Promise<void>, maxRetries = 2) {
  const producer = new QueueProducer<T>(name, connection);
  const consumer = new QueueConsumer<T>(
    name,
    connection,
    async (batch) => {
      for (const message of batch.messages) await handler(message);
    },
    { concurrency: 2, maxRetries, retryDelaySeconds: 0.2, onDeadLetter: (dead) => deadLetters.push(dead) },
  );
  closers.push(() => consumer.close(), () => producer.close());
  return producer;
}

const deadLetters: Array<{ queue: string; attempts: number; error?: string }> = [];

describe.skipIf(!brokerConnection)("QueueProducer and QueueConsumer", () => {
  it("delivers a body as it was sent, Dates included, and acks a handler that returns", async () => {
    const received: Array<QueueMessage<{ at: Date; tags: Set<string> }>> = [];
    const producer = open<{ at: Date; tags: Set<string> }>(uniqueName("deliver"), async (message) => {
      received.push(message);
    });
    const at = new Date("2026-12-03T10:00:00Z");
    await producer.send({ at, tags: new Set(["a"]) });

    const [message] = await eventually(() => (received.length === 1 ? received : undefined));
    expect(message!.body.at).toBeInstanceOf(Date);
    expect(message!.body.at.toISOString()).toBe(at.toISOString());
    expect(message!.body.tags.has("a")).toBe(true);
    expect(message!.attempts).toBe(1);
    await Bun.sleep(400);
    expect(received.length).toBe(1);
  });

  it("redelivers a retried message with one more attempt and the same id", async () => {
    const seen: Array<{ id: string; attempts: number }> = [];
    const producer = open<string>(uniqueName("retry"), async (message) => {
      seen.push({ id: message.id, attempts: message.attempts });
      if (message.attempts === 1) message.retry({ delaySeconds: 0.3 });
    });
    const started = Date.now();
    await producer.send("x");

    await eventually(() => (seen.length === 2 ? seen : undefined));
    expect(seen[1]!.attempts).toBe(2);
    expect(seen[1]!.id).toBe(seen[0]!.id);
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  });

  it("retries a handler that throws, then reports the message dead after maxRetries", async () => {
    const name = uniqueName("dead");
    let calls = 0;
    const producer = open<string>(name, async () => {
      calls += 1;
      throw new Error("boom");
    });
    await producer.send("x");

    const dead = await eventually(() => deadLetters.find((entry) => entry.queue === name));
    expect(dead.attempts).toBe(3);
    expect(dead.error).toBe("boom");
    expect(calls).toBe(3);
  });

  it("holds a delayed message back", async () => {
    let receivedAt = 0;
    const producer = open<string>(uniqueName("delay"), async () => {
      receivedAt = Date.now();
    });
    const sentAt = Date.now();
    await producer.sendBatch([{ body: "x", delaySeconds: 0.5 }]);

    await eventually(() => (receivedAt ? receivedAt : undefined));
    expect(receivedAt - sentAt).toBeGreaterThanOrEqual(450);
  });
});

describe.skipIf(!brokerConnection)("CronSchedule", () => {
  it("runs its handler on each tick", async () => {
    const ticks: Date[] = [];
    // Six fields: every second.
    const schedule = await CronSchedule.start(uniqueName("cron"), connection, {
      cron: "* * * * * *",
      handler: async (time) => {
        ticks.push(time);
      },
    });
    closers.push(() => schedule.close());

    await eventually(() => (ticks.length >= 2 ? ticks : undefined), 5000);
    expect(ticks[0]).toBeInstanceOf(Date);
  });
});
