import { randomUUID } from "node:crypto";
import { Queue, Worker } from "bunqueue/client";
import { parse, stringify } from "devalue";
import type { Pool, PoolClient } from "pg";
import { type BrokerConnection, toConnectionOptions } from "../queue/connection";
import { durationMs } from "./duration";
import { NonRetryableError, WorkflowRunnerLostError, restoredError } from "./errors";

export type Duration = string | number;

export interface WorkflowStepConfig {
  retries?: { limit: number; delay: Duration; backoff?: "constant" | "linear" | "exponential" };
  timeout?: Duration;
}

/** The step API of a run, as Cloudflare Workflows gives it. */
export interface WorkflowStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(name: string, config: WorkflowStepConfig | unknown, callback: () => Promise<T>): Promise<T>;
}

export interface WorkflowEvent<P> {
  readonly payload: Readonly<P>;
  readonly timestamp: Date;
  readonly instanceId: string;
}

export type WorkflowRun<P, R> = (event: WorkflowEvent<P>, step: WorkflowStep) => Promise<R>;

export type WorkflowStatus = "queued" | "running" | "complete" | "errored" | "terminated" | "unknown";

export interface WorkflowInstanceStatus {
  status: WorkflowStatus;
  output?: unknown;
  error?: { name: string; message: string };
}

export interface WorkflowInstance {
  readonly id: string;
  status(): Promise<WorkflowInstanceStatus>;
  /** Runs again. With `from`, keeps the steps saved before that step. */
  restart(options?: { from?: { name: string; count?: number } }): Promise<void>;
  terminate(): Promise<void>;
}

export interface WorkflowRetention {
  successRetention?: Duration;
  errorRetention?: Duration;
}

export interface DurableWorkflowOptions {
  pool: Pool;
  connection: BrokerConnection;
  /** Runs at the same time in this process. Default 5. */
  concurrency?: number;
  /** A running instance whose heartbeat is older than this goes to a new runner. Default 2 minutes. */
  staleAfterMs?: number;
  heartbeatMs?: number;
  sweepMs?: number;
}

/** Cloudflare's defaults for a step without a config. */
const DEFAULT_RETRIES = { limit: 5, delay: 10_000, backoff: "exponential" as const };
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_RETENTION = { successRetention: "7 days", errorRetention: "30 days" };

interface RunJob {
  key: string;
  run: number;
}

/**
 * A durable workflow with the replay model of Cloudflare Workflows. A run is
 * ordinary code; each `step.do` saves its result in Postgres under its name,
 * and a replay after a crash, takeover or restart returns the saved result
 * instead of running the step again. bunqueue delivers the runs.
 *
 * Any process can `create` and `get`; only a process that calls `start`
 * runs instances.
 */
export class DurableWorkflow<P = unknown, R = unknown> {
  private readonly queue: Queue<RunJob>;
  private worker: Worker<RunJob> | null = null;
  private sweeper: ReturnType<typeof setInterval> | null = null;
  private readonly staleAfterMs: number;
  private readonly heartbeatMs: number;

  constructor(
    readonly name: string,
    private readonly options: DurableWorkflowOptions,
  ) {
    this.queue = new Queue<RunJob>(`workflow:${name}`, { connection: toConnectionOptions(options.connection) });
    this.staleAfterMs = options.staleAfterMs ?? 120_000;
    this.heartbeatMs = options.heartbeatMs ?? Math.max(1000, Math.floor(this.staleAfterMs / 4));
  }

  private keyOf(id: string): string {
    return `${this.name}:${id}`;
  }

  async create(input: { id?: string; params: P; retention?: WorkflowRetention }): Promise<WorkflowInstance> {
    const id = input.id ?? randomUUID();
    const retention = { ...DEFAULT_RETENTION, ...input.retention };
    const inserted = await this.options.pool.query(
      `insert into workflow_instances
         (key, workflow, instance_id, status, params, run_count, success_retention_seconds, error_retention_seconds)
       values ($1, $2, $3, 'queued', $4, 1, $5, $6)
       on conflict (key) do nothing`,
      [
        this.keyOf(id),
        this.name,
        id,
        stringify(input.params),
        Math.ceil(durationMs(retention.successRetention) / 1000),
        Math.ceil(durationMs(retention.errorRetention) / 1000),
      ],
    );
    if (inserted.rowCount === 0) {
      throw new Error(`Workflow instance ${id} already exists.`);
    }
    await this.enqueue({ key: this.keyOf(id), run: 1 });
    return this.handle(id);
  }

  async get(id: string): Promise<WorkflowInstance> {
    const found = await this.options.pool.query(`select 1 from workflow_instances where key = $1`, [this.keyOf(id)]);
    if (found.rowCount === 0) throw new Error(`Workflow instance ${id} not found.`);
    return this.handle(id);
  }

  private handle(id: string): WorkflowInstance {
    const key = this.keyOf(id);
    const pool = this.options.pool;
    return {
      id,
      status: async () => {
        const { rows } = await pool.query(
          `select status, output, error_name, error_message from workflow_instances where key = $1`,
          [key],
        );
        const row = rows[0];
        if (!row) return { status: "unknown" };
        const status: WorkflowInstanceStatus = { status: row.status };
        if (row.status === "complete" && row.output !== null) status.output = parse(row.output);
        if (row.status === "errored") status.error = { name: row.error_name ?? "Error", message: row.error_message ?? "" };
        return status;
      },
      restart: async (options) => {
        const run = await withTransaction(pool, async (client) => {
          if (options?.from) {
            const step = await client.query(
              `select seq from workflow_steps where instance_key = $1 and name = $2`,
              [key, options.from.name],
            );
            if (step.rowCount === 0) throw new Error(`Workflow instance ${id} has no saved step "${options.from.name}".`);
            await client.query(`delete from workflow_steps where instance_key = $1 and seq >= $2`, [key, step.rows[0].seq]);
          } else {
            await client.query(`delete from workflow_steps where instance_key = $1`, [key]);
          }
          const updated = await client.query(
            `update workflow_instances
             set status = 'queued', run_count = run_count + 1, runner_token = null, heartbeat_at = null,
                 output = null, error_name = null, error_message = null, expires_at = null, updated_at = now()
             where key = $1 returning run_count`,
            [key],
          );
          if (updated.rowCount === 0) throw new Error(`Workflow instance ${id} not found.`);
          return updated.rows[0].run_count as number;
        });
        await this.enqueue({ key, run });
      },
      terminate: async () => {
        await pool.query(
          `update workflow_instances
           set status = 'terminated', runner_token = null, updated_at = now(),
               expires_at = now() + make_interval(secs => error_retention_seconds)
           where key = $1 and status in ('queued', 'running')`,
          [key],
        );
      },
    };
  }

  private async enqueue(job: RunJob): Promise<void> {
    // A few tries: they only cover a runner process that stopped mid-run.
    await this.queue.add("run", job, { attempts: 3, removeOnComplete: true, removeOnFail: true });
  }

  /** Starts running instances in this process. */
  async start(run: WorkflowRun<P, R>): Promise<void> {
    if (this.worker) throw new Error(`Workflow ${this.name} is already running.`);
    this.worker = new Worker<RunJob>(
      `workflow:${this.name}`,
      async (job) => {
        await this.execute(job.data, run);
      },
      { connection: toConnectionOptions(this.options.connection), concurrency: this.options.concurrency ?? 5 },
    );
    const sweepMs = this.options.sweepMs ?? 30_000;
    this.sweeper = setInterval(() => {
      this.sweep().catch((error) =>
        console.error(JSON.stringify({ eventType: "workflow_sweep_failed", workflow: this.name, error: String(error) })),
      );
    }, sweepMs);
  }

  /** Hands stale runs to a runner again and deletes expired instances. */
  async sweep(): Promise<void> {
    const pool = this.options.pool;
    const staleSeconds = this.staleAfterMs / 1000;
    const { rows } = await pool.query(
      `select key, run_count from workflow_instances
       where workflow = $1
         and ((status = 'running' and heartbeat_at < now() - make_interval(secs => $2))
           or (status = 'queued' and updated_at < now() - make_interval(secs => $2)))`,
      [this.name, staleSeconds],
    );
    for (const row of rows) {
      // Moves updated_at, so a queued run is not sent again on every sweep.
      await pool.query(`update workflow_instances set updated_at = now() where key = $1 and status = 'queued'`, [row.key]);
      await this.enqueue({ key: row.key, run: row.run_count });
    }
    await pool.query(`delete from workflow_instances where workflow = $1 and expires_at < now()`, [this.name]);
  }

  private async execute(job: RunJob, run: WorkflowRun<P, R>): Promise<void> {
    const pool = this.options.pool;
    const token = randomUUID();
    const staleSeconds = this.staleAfterMs / 1000;
    const claimed = await pool.query(
      `update workflow_instances
       set status = 'running', runner_token = $3, heartbeat_at = now(), updated_at = now()
       where key = $1 and run_count = $2
         and (status = 'queued' or (status = 'running' and heartbeat_at < now() - make_interval(secs => $4)))
       returning instance_id, params, created_at`,
      [job.key, job.run, token, staleSeconds],
    );
    const instance = claimed.rows[0];
    // Another runner has it, it finished, or a restart replaced this run.
    if (!instance) return;

    const lost = new AbortController();
    const heartbeat = setInterval(() => {
      pool
        .query(`update workflow_instances set heartbeat_at = now() where key = $1 and runner_token = $2`, [job.key, token])
        .then((result) => {
          if (result.rowCount === 0) lost.abort();
        })
        .catch(() => undefined);
    }, this.heartbeatMs);

    const step = createStep(pool, job.key, token, lost.signal);
    try {
      const output = await run(
        { payload: parse(instance.params) as P, timestamp: instance.created_at, instanceId: instance.instance_id },
        step,
      );
      await pool.query(
        `update workflow_instances
         set status = 'complete', output = $3, runner_token = null, updated_at = now(),
             expires_at = now() + make_interval(secs => success_retention_seconds)
         where key = $1 and runner_token = $2`,
        [job.key, token, output === undefined ? null : stringify(output)],
      );
    } catch (error) {
      if (lost.signal.aborted || error instanceof WorkflowRunnerLostError) return;
      const failure = error instanceof Error ? error : new Error(String(error));
      await pool.query(
        `update workflow_instances
         set status = 'errored', error_name = $3, error_message = $4, runner_token = null, updated_at = now(),
             expires_at = now() + make_interval(secs => error_retention_seconds)
         where key = $1 and runner_token = $2`,
        [job.key, token, failure.name, failure.message],
      );
    } finally {
      clearInterval(heartbeat);
    }
  }

  async close(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    await this.worker?.close();
    await this.queue.close();
  }
}

function createStep(pool: Pool, key: string, token: string, lost: AbortSignal): WorkflowStep {
  async function doStep<T>(name: string, configOrCallback: unknown, maybeCallback?: () => Promise<T>): Promise<T> {
    const callback = (maybeCallback ?? configOrCallback) as () => Promise<T>;
    const config = (maybeCallback ? configOrCallback : undefined) as WorkflowStepConfig | undefined;
    if (lost.aborted) throw new WorkflowRunnerLostError(`Lost the run before step "${name}".`);

    const saved = await pool.query(
      `select status, output, error_name, error_message from workflow_steps where instance_key = $1 and name = $2`,
      [key, name],
    );
    const row = saved.rows[0];
    if (row?.status === "complete") return (row.output === null ? undefined : parse(row.output)) as T;
    if (row?.status === "errored") throw restoredError(row.error_name, row.error_message);

    const retries = config?.retries ?? DEFAULT_RETRIES;
    const timeoutMs = config?.timeout === undefined ? DEFAULT_TIMEOUT_MS : durationMs(config.timeout);
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        const value = await withTimeout(callback(), timeoutMs, name);
        await saveStep(pool, key, token, name, { status: "complete", output: value, attempts: attempt });
        return value;
      } catch (error) {
        if (error instanceof WorkflowRunnerLostError) throw error;
        const failure = error instanceof Error ? error : new Error(String(error));
        const final = failure.name === NonRetryableError.name || attempt > retries.limit || lost.aborted;
        if (final) {
          await saveStep(pool, key, token, name, { status: "errored", error: failure, attempts: attempt });
          throw failure;
        }
        await sleep(retryDelayMs(retries, attempt), lost);
      }
    }
  }
  return { do: doStep } as WorkflowStep;
}

async function saveStep(
  pool: Pool,
  key: string,
  token: string,
  name: string,
  result: { status: "complete"; output: unknown; attempts: number } | { status: "errored"; error: Error; attempts: number },
): Promise<void> {
  // Only the runner that owns the instance may record a step.
  const saved = await pool.query(
    `insert into workflow_steps (instance_key, name, status, output, error_name, error_message, attempts)
     select $1, $3, $4, $5, $6, $7, $8
     where exists (select 1 from workflow_instances where key = $1 and runner_token = $2)
     on conflict (instance_key, name) do nothing`,
    [
      key,
      token,
      name,
      result.status,
      result.status === "complete" && result.output !== undefined ? stringify(result.output) : null,
      result.status === "errored" ? result.error.name : null,
      result.status === "errored" ? result.error.message : null,
      result.attempts,
    ],
  );
  if (saved.rowCount === 0) {
    const owned = await pool.query(`select 1 from workflow_instances where key = $1 and runner_token = $2`, [key, token]);
    if (owned.rowCount === 0) throw new WorkflowRunnerLostError(`Lost the run at step "${name}".`);
  }
}

function retryDelayMs(retries: NonNullable<WorkflowStepConfig["retries"]>, attempt: number): number {
  const base = durationMs(retries.delay);
  switch (retries.backoff ?? "exponential") {
    case "constant":
      return base;
    case "linear":
      return base * attempt;
    case "exponential":
      return base * 2 ** (attempt - 1);
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Step "${name}" timed out after ${timeoutMs} ms.`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new WorkflowRunnerLostError("Lost the run while waiting to retry."));
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new WorkflowRunnerLostError("Lost the run while waiting to retry."));
      },
      { once: true },
    );
  });
}

async function withTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
