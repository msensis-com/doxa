/** `cloudflare:email` for the Bun runtime: email goes through SMTP, so sending one this way is an error. */
export class EmailMessage {
  constructor() {
    throw new Error("cloudflare:email is not available: send email through @doxahq/email.");
  }
}
