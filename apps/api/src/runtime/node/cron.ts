import type { Env } from "../../env";
import { runScheduledJobs } from "../../scheduled";
import { BackgroundTasks } from "./background-tasks";

export type RunJobs = (scheduledTime: number, env: Env, context: ExecutionContext) => void;

/** Runs `work` while this process holds the cron lock. Resolves false, without running it, when another holds it. */
export type WithCronLock = (env: Env, work: () => Promise<void>) => Promise<boolean>;

/** The API's cron schedule: every 5 minutes, as the Worker's cron trigger ran. */
export const API_CRON = "*/5 * * * *";

export interface CronTickDeps {
  env: Env;
  /** Process-wide work that shutdown waits for. */
  tasks: BackgroundTasks;
  /** Runs the jobs of one tick. Tests replace it. */
  runJobs?: RunJobs;
  /** The lock that one tick holds, so two processes never run the jobs at once (see `cron-lease.ts`). */
  withLock: WithCronLock;
}

export type CronTickResult = "ran" | "skipped: previous tick still running" | "skipped: another process holds the lock";

/**
 * Runs the jobs of one 5-minute tick (the broker's cron schedule calls it).
 * A tick is skipped when the previous tick still runs here, or when another
 * process holds the lock.
 */
export function createCronTick(deps: CronTickDeps): (scheduledTime: number) => Promise<CronTickResult> {
  const runJobs = deps.runJobs ?? runScheduledJobs;
  let running = false;

  return async (scheduledTime) => {
    if (running) return "skipped: previous tick still running";
    running = true;
    const tick = deps
      .withLock(deps.env, () => runTick(scheduledTime, deps.env, runJobs))
      .finally(() => {
        running = false;
      });
    deps.tasks.track(tick);
    return (await tick) ? "ran" : "skipped: another process holds the lock";
  };
}

/** Runs the jobs of one tick and waits for all of them, also work that they start. */
async function runTick(scheduledTime: number, env: Env, runJobs: RunJobs): Promise<void> {
  const jobs = new BackgroundTasks();
  runJobs(scheduledTime, env, jobs.createExecutionContext());
  await jobs.settled();
}
