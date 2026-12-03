import { Queue, Worker } from "bunqueue/client";
import { type BrokerConnection, toConnectionOptions } from "./connection";

export interface ScheduleOptions {
  /** Five-field cron, in UTC, for example "*\/5 * * * *". */
  cron: string;
  /** Runs `handler` with the time the tick was planned for. */
  handler: (scheduledTime: Date) => Promise<void>;
}

/**
 * A cron schedule, in place of a Worker's cron trigger. The broker owns the
 * schedule, so it fires once per tick however many processes register it.
 * A tick that is still running when the next one comes skips the next one.
 */
export class CronSchedule {
  private readonly queue: Queue<{ scheduledTime?: number }>;
  private readonly worker: Worker<{ scheduledTime?: number }>;

  private constructor(
    readonly name: string,
    connection: BrokerConnection,
    handler: ScheduleOptions["handler"],
  ) {
    const options = { connection: toConnectionOptions(connection) };
    this.queue = new Queue(`cron:${name}`, options);
    this.worker = new Worker(
      `cron:${name}`,
      async (job) => {
        await handler(new Date(job.timestamp));
      },
      { ...options, concurrency: 1 },
    );
  }

  static async start(name: string, connection: BrokerConnection, options: ScheduleOptions): Promise<CronSchedule> {
    const schedule = new CronSchedule(name, connection, options.handler);
    await schedule.queue.upsertJobScheduler(
      name,
      { pattern: options.cron, timezone: "UTC", preventOverlap: true, skipMissedOnRestart: true },
      { name: "tick", data: {}, opts: { attempts: 1, removeOnComplete: true, removeOnFail: true } },
    );
    return schedule;
  }

  async close(): Promise<void> {
    await this.worker.close();
    await this.queue.close();
  }
}
