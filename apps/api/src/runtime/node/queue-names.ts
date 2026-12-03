import { QUEUE_NAMES } from "@doxahq/api-bridge";

/** The bunqueue queues of the API (`QUEUE_NAMES` in `@doxahq/api-bridge`, which the consumers share). */
export const GENERATION_QUEUE_NAME = QUEUE_NAMES.generation;
export const EMAIL_QUEUE_NAME = QUEUE_NAMES.email;
