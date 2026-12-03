import nodemailer from "nodemailer";
import type { EmailAddress } from "../../address";
import type { EmailMessage } from "../../message";
import { emailFailed, emailSent, type EmailFailureKind, type SendEmailResult } from "../../send-result";
import type { EmailTransport } from "../../transport";

export const SMTP_PROVIDER = "smtp";

/** The part of a nodemailer transporter that this transport uses. Tests pass their own. */
export interface SmtpSender {
  sendMail(mail: Record<string, unknown>): Promise<{ messageId?: string; rejected?: unknown[] }>;
}

/**
 * Sends through an SMTP server: a relay, a provider's SMTP endpoint, or
 * Mailpit in development. `SMTP_URL` holds the server, for example
 * `smtps://user:password@smtp.example.com:465` or `smtp://mailpit:1025`.
 */
export class SmtpEmailTransport implements EmailTransport {
  readonly provider = SMTP_PROVIDER;

  constructor(private readonly sender: SmtpSender) {}

  static fromUrl(url: string): SmtpEmailTransport {
    // Add `?pool=true` to the URL to keep connections open between sends.
    return new SmtpEmailTransport(nodemailer.createTransport(url));
  }

  async send(message: EmailMessage): Promise<SendEmailResult> {
    try {
      const info = await this.sender.sendMail({
        from: mailbox(message.from),
        to: message.to.map(mailbox),
        cc: message.cc?.map(mailbox),
        bcc: message.bcc?.map(mailbox),
        replyTo: message.replyTo ? mailbox(message.replyTo) : undefined,
        subject: message.subject,
        html: message.html,
        text: message.text,
        headers: message.headers,
        // A stable Message-ID lets a receiving server drop a resent copy.
        messageId: message.idempotencyKey ? `<${message.idempotencyKey}@doxa.local>` : undefined,
      });
      if (info.rejected && info.rejected.length > 0) {
        return emailFailed(this.provider, "rejected", "The SMTP server refused every recipient.");
      }
      return emailSent(this.provider, info.messageId ?? "");
    } catch (error) {
      const { kind, code } = classifySmtpError(error);
      return emailFailed(this.provider, kind, error instanceof Error ? error.message : String(error), code);
    }
  }
}

function mailbox(address: EmailAddress): { name: string; address: string } | string {
  return address.name ? { name: address.name, address: address.address } : address.address;
}

/**
 * Maps a nodemailer error to a failure kind: its `code` for connection,
 * login and message errors, else the SMTP reply code (RFC 5321).
 */
export function classifySmtpError(error: unknown): { kind: EmailFailureKind; code?: string } {
  const detail = (error ?? {}) as { code?: string; responseCode?: number };
  const code = detail.responseCode ? String(detail.responseCode) : detail.code;
  switch (detail.code) {
    case "EAUTH":
    case "ETLS":
    case "ECONFIG":
      return { kind: "configuration", code };
    case "EENVELOPE":
    case "EMESSAGE":
      return { kind: "invalid_message", code };
    case "ECONNECTION":
    case "ETIMEDOUT":
    case "ESOCKET":
    case "EDNS":
      return { kind: "unavailable", code };
  }
  const reply = detail.responseCode;
  if (reply === 421 || reply === 450 || reply === 451) return { kind: "rate_limited", code };
  if (reply === 452) return { kind: "quota_exceeded", code };
  if (reply !== undefined && reply >= 400 && reply < 500) return { kind: "unavailable", code };
  if (reply === 530 || reply === 535) return { kind: "configuration", code };
  if (reply === 550 || reply === 551 || reply === 553 || reply === 554) return { kind: "rejected", code };
  if (reply === 552) return { kind: "quota_exceeded", code };
  if (reply !== undefined && reply >= 500) return { kind: "invalid_message", code };
  return { kind: "unavailable", code };
}
