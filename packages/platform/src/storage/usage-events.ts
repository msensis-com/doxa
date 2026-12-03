import type { Pool } from "pg";

/** The columns of `usage_events` (packages/db): one index, four blobs, two doubles. */
const MAX_BLOBS = 4;
const MAX_DOUBLES = 2;
const DEFAULT_FLUSH_MS = 2000;
const DEFAULT_BATCH_SIZE = 200;
/** Points kept while Postgres is down. Older ones are dropped: a metric never fails a request. */
const MAX_PENDING = 10_000;

interface PendingPoint {
  recordedAt: Date;
  index1: string | null;
  blobs: (string | null)[];
  doubles: (number | null)[];
}

export interface UsageEventsDatasetOptions {
  pool: Pool;
  /** The dataset name, as the Analytics Engine binding named it (for example `doxa_search_usage`). */
  dataset: string;
  flushMs?: number;
  batchSize?: number;
}

/**
 * Analytics Engine's `writeDataPoint` on Postgres. Points are buffered and
 * written in batches into `usage_events`; a write never waits and never
 * throws, as with Analytics Engine. Readers query the table with SQL.
 */
export class UsageEventsDataset implements AnalyticsEngineDataset {
  private pending: PendingPoint[] = [];
  private flushing: Promise<void> | null = null;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly batchSize: number;

  constructor(private readonly options: UsageEventsDatasetOptions) {
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.timer = setInterval(() => void this.flush(), options.flushMs ?? DEFAULT_FLUSH_MS);
    this.timer.unref?.();
  }

  writeDataPoint(point?: AnalyticsEngineDataPoint): void {
    const blobs = (point?.blobs ?? []).map((blob) => (blob === null ? null : typeof blob === "string" ? blob : new TextDecoder().decode(blob)));
    const doubles = point?.doubles ?? [];
    if (blobs.length > MAX_BLOBS || doubles.length > MAX_DOUBLES) {
      console.warn(JSON.stringify({ event: "usage_event_too_wide", dataset: this.options.dataset }));
      return;
    }
    const index = point?.indexes?.[0];
    this.pending.push({
      recordedAt: new Date(),
      index1: index === undefined || index === null ? null : typeof index === "string" ? index : new TextDecoder().decode(index),
      blobs,
      doubles,
    });
    if (this.pending.length > MAX_PENDING) this.pending.splice(0, this.pending.length - MAX_PENDING);
    if (this.pending.length >= this.batchSize) void this.flush();
  }

  /** Writes the buffered points. Concurrent calls share one write. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (this.pending.length === 0) return Promise.resolve();
    this.flushing = this.writePending().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
    if (this.pending.length > 0) await this.flush();
  }

  private async writePending(): Promise<void> {
    while (this.pending.length > 0) {
      const batch = this.pending.slice(0, this.batchSize);
      const values: unknown[] = [];
      const rows = batch.map((point, row) => {
        const base = row * 9;
        values.push(
          this.options.dataset,
          point.recordedAt,
          point.index1,
          point.blobs[0] ?? null,
          point.blobs[1] ?? null,
          point.blobs[2] ?? null,
          point.blobs[3] ?? null,
          point.doubles[0] ?? null,
          point.doubles[1] ?? null,
        );
        return `(${Array.from({ length: 9 }, (_, column) => `$${base + column + 1}`).join(", ")})`;
      });
      try {
        await this.options.pool.query(
          `insert into usage_events (dataset, recorded_at, index1, blob1, blob2, blob3, blob4, double1, double2) values ${rows.join(", ")}`,
          values,
        );
        this.pending.splice(0, batch.length);
      } catch (cause) {
        console.warn(
          JSON.stringify({
            event: "usage_events_write_failed",
            dataset: this.options.dataset,
            points: batch.length,
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        );
        return;
      }
    }
  }
}
