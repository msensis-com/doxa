import { describe, expect, it } from "vitest";
import { SmtpEmailTransport, classifySmtpError, type EmailMessage, type SmtpSender } from "../src";

const message: EmailMessage = {
  from: { address: "no-reply@example.com", name: "Doxa" },
  to: [{ address: "a@example.com" }],
  replyTo: { address: "support@example.com" },
  subject: "Hello",
  html: "<p>Hi</p>",
  text: "Hi",
  headers: { "List-Unsubscribe": "<https://example.com/u>" },
  idempotencyKey: "delivery-1",
};

function sender(result: Awaited<ReturnType<SmtpSender["sendMail"]>> | Error) {
  const sent: Record<string, unknown>[] = [];
  const smtp: SmtpSender = {
    async sendMail(mail) {
      sent.push(mail);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { smtp, sent };
}

function smtpError(fields: { code?: string; responseCode?: number }): Error {
  return Object.assign(new Error("smtp failed"), fields);
}

describe("SmtpEmailTransport", () => {
  it("sends the message with its mailboxes, headers and a stable Message-ID", async () => {
    const { smtp, sent } = sender({ messageId: "<m1@example.com>" });
    const result = await new SmtpEmailTransport(smtp).send(message);

    expect(result).toEqual({ ok: true, provider: "smtp", messageId: "<m1@example.com>" });
    expect(sent[0]).toMatchObject({
      from: { name: "Doxa", address: "no-reply@example.com" },
      to: ["a@example.com"],
      replyTo: "support@example.com",
      subject: "Hello",
      text: "Hi",
      headers: { "List-Unsubscribe": "<https://example.com/u>" },
      messageId: "<delivery-1@doxa.local>",
    });
  });

  it("reports a send whose recipients were all refused", async () => {
    const { smtp } = sender({ messageId: "<m1@example.com>", rejected: ["a@example.com"] });
    const result = await new SmtpEmailTransport(smtp).send(message);
    expect(result).toMatchObject({ ok: false, kind: "rejected", retryable: false });
  });

  it("turns a thrown error into a failure, without throwing", async () => {
    const { smtp } = sender(smtpError({ code: "ECONNECTION" }));
    const result = await new SmtpEmailTransport(smtp).send(message);
    expect(result).toMatchObject({ ok: false, kind: "unavailable", retryable: true, providerCode: "ECONNECTION" });
  });
});

describe("classifySmtpError", () => {
  it.each([
    [{ code: "EAUTH", responseCode: 535 }, "configuration"],
    [{ code: "EENVELOPE" }, "invalid_message"],
    [{ code: "ETIMEDOUT" }, "unavailable"],
    [{ responseCode: 421 }, "rate_limited"],
    [{ responseCode: 452 }, "quota_exceeded"],
    [{ responseCode: 451 }, "rate_limited"],
    [{ responseCode: 447 }, "unavailable"],
    [{ responseCode: 550 }, "rejected"],
    [{ responseCode: 552 }, "quota_exceeded"],
    [{ responseCode: 501 }, "invalid_message"],
    [{}, "unavailable"],
  ])("classifies %j as %s", (fields, kind) => {
    expect(classifySmtpError(smtpError(fields)).kind).toBe(kind);
  });
});
