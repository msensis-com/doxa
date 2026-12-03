import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Pool } from "pg";
import { DurableWorkflow, NonRetryableError, type WorkflowRun } from "../src/workflow";
import { brokerConnection, databaseUrl, eventually, uniqueName } from "./helpers";

const enabled = Boolean(brokerConnection && databaseUrl);

describe.skipIf(!enabled)("DurableWorkflow", () => {
  let pool: Pool;
  const open: DurableWorkflow<any, any>[] = [];

  beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl, max: 5 });
  });
  afterEach(async () => {
    while (open.length > 0) await open.pop()!.close();
  });
  afterAll(async () => {
    await pool.query(`delete from workflow_instances where workflow like 'test-%'`);
    await pool.end();
  });

  async function start<P, R>(run: WorkflowRun<P, R>, options: { staleAfterMs?: number; sweepMs?: number } = {}) {
    const workflow = new DurableWorkflow<P, R>(uniqueName("test-wf"), {
      pool,
      connection: brokerConnection!,
      heartbeatMs: 100,
      ...options,
    });
    open.push(workflow);
    await workflow.start(run);
    return workflow;
  }

  async function settled(workflow: DurableWorkflow<any, any>, id: string, wanted = ["complete", "errored", "terminated"]) {
    const instance = await workflow.get(id);
    return eventually(async () => {
      const status = await instance.status();
      return wanted.includes(status.status) ? status : undefined;
    });
  }

  it("runs the steps and keeps the output", async () => {
    const workflow = await start<{ n: number }, { total: number; at: Date }>(async (event, step) => {
      const a = await step.do("a", async () => event.payload.n + 1);
      const b = await step.do("b", { retries: { limit: 0, delay: 0 } }, async () => a * 10);
      return { total: b, at: new Date("2026-01-01T00:00:00Z") };
    });
    await workflow.create({ id: "one", params: { n: 1 } });

    const status = await settled(workflow, "one");
    expect(status.status).toBe("complete");
    expect(status.output).toEqual({ total: 20, at: new Date("2026-01-01T00:00:00Z") });
  });

  it("refuses a second instance with the same id", async () => {
    const workflow = await start(async () => "done");
    await workflow.create({ id: "dup", params: {} });
    await expect(workflow.create({ id: "dup", params: {} })).rejects.toThrow(/already exists/);
  });

  it("retries a failing step with its config, then succeeds", async () => {
    let tries = 0;
    const workflow = await start(async (_event, step) =>
      step.do("flaky", { retries: { limit: 3, delay: 20, backoff: "constant" } }, async () => {
        tries += 1;
        if (tries < 3) throw new Error("not yet");
        return tries;
      }),
    );
    await workflow.create({ id: "flaky", params: {} });

    expect((await settled(workflow, "flaky")).output).toBe(3);
  });

  it("does not retry a NonRetryableError and fails the run with it", async () => {
    let tries = 0;
    const workflow = await start(async (_event, step) =>
      step.do("fatal", { retries: { limit: 5, delay: 20 } }, async () => {
        tries += 1;
        throw new NonRetryableError("stop here");
      }),
    );
    await workflow.create({ id: "fatal", params: {} });

    const status = await settled(workflow, "fatal");
    expect(status.status).toBe("errored");
    expect(status.error).toEqual({ name: "NonRetryableError", message: "stop here" });
    expect(tries).toBe(1);
  });

  it("restarts from a failed step and keeps the steps before it", async () => {
    const runs = { a: 0, b: 0 };
    let failB = true;
    const workflow = await start(async (_event, step) => {
      const a = await step.do("a", async () => {
        runs.a += 1;
        return "A";
      });
      const b = await step.do("b", { retries: { limit: 0, delay: 0 } }, async () => {
        runs.b += 1;
        if (failB) throw new Error("b failed");
        return "B";
      });
      return a + b;
    });
    await workflow.create({ id: "resume", params: {} });
    expect((await settled(workflow, "resume")).status).toBe("errored");

    failB = false;
    await (await workflow.get("resume")).restart({ from: { name: "b" } });
    const status = await settled(workflow, "resume", ["complete"]);
    expect(status.output).toBe("AB");
    expect(runs).toEqual({ a: 1, b: 2 });
  });

  it("replays a caught step failure without running the step again", async () => {
    let fallbackRuns = 0;
    let finish = false;
    const workflow = await start(async (_event, step) => {
      let note = "none";
      try {
        await step.do("best-effort", { retries: { limit: 0, delay: 0 } }, async () => {
          fallbackRuns += 1;
          throw new Error("optional work failed");
        });
      } catch (error) {
        note = (error as Error).message;
      }
      await step.do("gate", { retries: { limit: 0, delay: 0 } }, async () => {
        if (!finish) throw new Error("gate closed");
      });
      return note;
    });
    await workflow.create({ id: "caught", params: {} });
    expect((await settled(workflow, "caught")).status).toBe("errored");

    finish = true;
    await (await workflow.get("caught")).restart({ from: { name: "gate" } });
    expect((await settled(workflow, "caught", ["complete"])).output).toBe("optional work failed");
    expect(fallbackRuns).toBe(1);
  });

  it("takes over a run whose runner stopped, and replays its saved steps", async () => {
    let aRuns = 0;
    const workflow = await start(
      async (_event, step) => {
        const a = await step.do("a", async () => {
          aRuns += 1;
          return "fresh";
        });
        return a;
      },
      { staleAfterMs: 500, sweepMs: 200 },
    );
    // A run that a stopped process left behind: running, a stale heartbeat, step "a" saved.
    const key = `${workflow.name}:orphan`;
    await pool.query(
      `insert into workflow_instances
         (key, workflow, instance_id, status, params, run_count, runner_token, heartbeat_at,
          success_retention_seconds, error_retention_seconds)
       values ($1, $2, 'orphan', 'running', '[{}]', 1, 'dead-runner', now() - interval '1 hour', 60, 60)`,
      [key, workflow.name],
    );
    await pool.query(
      `insert into workflow_steps (instance_key, name, status, output, attempts) values ($1, 'a', 'complete', '["saved"]', 1)`,
      [key],
    );

    const status = await settled(workflow, "orphan");
    expect(status.output).toBe("saved");
    expect(aRuns).toBe(0);
  });

  it("stops a terminated run without overwriting its status", async () => {
    let entered = false;
    let secondStepRan = false;
    const workflow = await start(async (_event, step) => {
      await step.do("slow", async () => {
        entered = true;
        await Bun.sleep(600);
      });
      await step.do("after", async () => {
        secondStepRan = true;
      });
    });
    await workflow.create({ id: "stop", params: {} });
    await eventually(() => (entered ? true : undefined));

    await (await workflow.get("stop")).terminate();
    await Bun.sleep(900);
    expect((await (await workflow.get("stop")).status()).status).toBe("terminated");
    expect(secondStepRan).toBe(false);
  });

  it("reports an unknown instance", async () => {
    const workflow = await start(async () => null);
    await expect(workflow.get("missing")).rejects.toThrow(/not found/);
  });
});
