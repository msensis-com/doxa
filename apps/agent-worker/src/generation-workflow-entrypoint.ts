import { NonRetryableError } from "@doxahq/platform/workflow/errors";
import type { GenerateJobMessage } from "@doxahq/contracts";
import type { Env } from "./index";
import {
  adaptGenerationWorkflowStep,
  GenerationNonRetryableError,
  GenerationWorkflowRunner,
  type GenerationWorkflowEvent,
  type GenerationWorkflowStep,
} from "./generation-workflow-runtime";

/**
 * The run function of the generation workflow (`DurableWorkflow` in
 * `@doxahq/platform/workflow`). A `GenerationNonRetryableError` becomes the
 * engine's `NonRetryableError`, so neither its step nor the run retries.
 */
export function runGenerationWorkflow(env: Env) {
  return async (event: Readonly<GenerationWorkflowEvent<GenerateJobMessage>>, step: GenerationWorkflowStep) => {
    try {
      return await new GenerationWorkflowRunner(env).run(
        event,
        adaptGenerationWorkflowStep(step, (error) => new NonRetryableError(error.message)),
      );
    } catch (error) {
      if (error instanceof GenerationNonRetryableError) throw new NonRetryableError(error.message);
      throw error;
    }
  };
}
