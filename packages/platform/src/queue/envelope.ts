import { parse, stringify } from "devalue";

/**
 * What one queue job carries. The body is devalue-encoded, so a `Date`,
 * `Map` or `Set` arrives as it was sent, as with Cloudflare Queues.
 */
export interface MessageEnvelope {
  /** Stays the same across retries. */
  id: string;
  /** devalue text of the body. */
  body: string;
  /** 1 on the first delivery. */
  attempts: number;
  /** When the message was first sent, in ms since the epoch. */
  sentAt: number;
}

export function encodeBody(body: unknown): string {
  return stringify(body);
}

export function decodeBody<T>(text: string): T {
  return parse(text) as T;
}
