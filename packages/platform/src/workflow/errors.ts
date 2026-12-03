/** A step error that must not be retried, as `cloudflare:workflows` names it. */
export class NonRetryableError extends Error {
  constructor(message: string, name = "NonRetryableError") {
    super(message);
    this.name = name;
  }
}

/** The runner lost its instance: it was terminated, restarted or taken over. */
export class WorkflowRunnerLostError extends Error {
  override name = "WorkflowRunnerLostError";
}

/** A step error read back from storage, with the name and message it had. */
export function restoredError(name: string | null, message: string | null): Error {
  const error = new Error(message ?? "Step failed.");
  error.name = name ?? "Error";
  return error;
}
