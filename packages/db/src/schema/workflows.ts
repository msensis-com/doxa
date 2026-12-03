import {
  bigserial,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * One run of a durable workflow (`@doxahq/platform/workflow`). The runner
 * that owns a running instance holds `runnerToken` and moves `heartbeatAt`
 * forward; a sweeper hands an instance with a stale heartbeat to a new runner,
 * which replays the run from its saved steps.
 */
export const workflowInstances = pgTable(
  "workflow_instances",
  {
    /** `{workflow}:{instance id}`, so two workflows can use the same instance ids. */
    key: text("key").primaryKey(),
    workflow: text("workflow").notNull(),
    instanceId: text("instance_id").notNull(),
    /** queued | running | complete | errored | terminated */
    status: text("status").notNull(),
    /** The event payload, devalue-encoded. */
    params: text("params").notNull(),
    /** The run's return value, devalue-encoded. */
    output: text("output"),
    errorName: text("error_name"),
    errorMessage: text("error_message"),
    /** Counts starts and restarts; part of each queue job id. */
    runCount: integer("run_count").default(0).notNull(),
    runnerToken: text("runner_token"),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    /** How long a complete instance is kept. */
    successRetentionSeconds: integer("success_retention_seconds").notNull(),
    /** How long an errored or terminated instance is kept, so a failed run can continue. */
    errorRetentionSeconds: integer("error_retention_seconds").notNull(),
    /** When a finished instance and its steps may be deleted. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (table) => [
    index("workflow_instances_active_idx").on(table.status, table.heartbeatAt),
    index("workflow_instances_expires_idx").on(table.expiresAt),
  ],
);

/**
 * The saved result of one step. A replay returns it instead of running the
 * step again. A step that failed after its retries keeps its error, so a
 * replay throws the same error without running it.
 */
export const workflowSteps = pgTable(
  "workflow_steps",
  {
    /** Insertion order: `restart({ from })` drops the step and every later one. */
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    instanceKey: text("instance_key")
      .notNull()
      .references(() => workflowInstances.key, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** complete | errored */
    status: text("status").notNull(),
    output: text("output"),
    errorName: text("error_name"),
    errorMessage: text("error_message"),
    attempts: integer("attempts").notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("workflow_steps_instance_name_idx").on(table.instanceKey, table.name)],
);
