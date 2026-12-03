/**
 * `cloudflare:workers` for the Bun runtime. The Bun services call entrypoint
 * classes directly or over the internal RPC, so these classes only keep their
 * constructor contract. Libraries written for Workers (the `agents` SDK, the
 * OAuth provider) import them at load time; nothing here runs Worker features.
 */
export class WorkerEntrypoint<Env = unknown> {
  protected readonly ctx: ExecutionContext;
  protected readonly env: Env;

  constructor(ctx: ExecutionContext, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class DurableObject<Env = unknown> {
  protected readonly ctx: unknown;
  protected readonly env: Env;

  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class WorkflowEntrypoint<Env = unknown> {
  protected readonly ctx: ExecutionContext;
  protected readonly env: Env;

  constructor(ctx: ExecutionContext, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class RpcTarget {}

/** Workers' module-level env and exports: empty, because the Bun services pass env explicitly. */
export const env: Record<string, unknown> = {};
export const exports: Record<string, unknown> = {};
