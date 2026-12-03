import { WorkerEntrypoint } from "cloudflare:workers";
import type { ClaimedEmailDelivery, EmailAttempt, EmailAttemptOutcome, EmailDeliveryRpc } from "@doxahq/email";
import type { Env } from "../../env";
import { EmailDeliveryService } from "./email-delivery-service";

/**
 * The API side of the email consumer (`apps/server/src/email`), which
 * calls it in the same process. Nothing else calls it.
 */
export class EmailDeliveryApi extends WorkerEntrypoint<Env> implements EmailDeliveryRpc {
  claimEmailDelivery(deliveryId: string): Promise<ClaimedEmailDelivery | null> {
    return EmailDeliveryService.fromEnv(this.env).claim(deliveryId);
  }

  recordEmailAttempt(attempt: EmailAttempt): Promise<EmailAttemptOutcome> {
    return EmailDeliveryService.fromEnv(this.env).record(attempt);
  }
}
