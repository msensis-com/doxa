import { describe, expect, it, vi } from "vitest";
import { clientIpRateLimitKey } from "@doxahq/contracts/client-ip";
import { limitPublicRequest, type PublicRateLimiters } from "../../../src/runtime/node/public-rate-limit";
import { asPublicRequest } from "../../../src/runtime/node/request-router";

function limiter(success: boolean) {
  return { limit: vi.fn(async () => ({ success })) };
}

function limiters(overrides: Partial<Record<keyof PublicRateLimiters, ReturnType<typeof limiter>>> = {}) {
  return {
    API_OAUTH_REGISTER_LIMITER: limiter(true),
    API_OAUTH_LIMITER: limiter(true),
    API_AGENT_IDENTITY_LIMITER: limiter(true),
    API_PUBLIC_LIMITER: limiter(true),
    ...overrides,
  };
}

function from(ip: string, url: string, init: RequestInit = {}) {
  return new Request(url, { ...init, headers: { "cf-connecting-ip": ip, ...(init.headers ?? {}) } });
}

describe("public rate limits", () => {
  it("answers 429 for client registration over the limit", async () => {
    const set = limiters({ API_OAUTH_REGISTER_LIMITER: limiter(false) });

    const response = await limitPublicRequest(from("203.0.113.9", "https://api.doxa.so/oauth/register", { method: "POST", body: "{}" }), set);

    expect(response?.status).toBe(429);
    expect(response?.headers.get("retry-after")).toBe("60");
    expect(set.API_OAUTH_REGISTER_LIMITER.limit).toHaveBeenCalledWith({ key: "203.0.113.9" });
  });

  it("gives agent registration its own budget", async () => {
    const set = limiters({ API_AGENT_IDENTITY_LIMITER: limiter(false) });

    const response = await limitPublicRequest(from("203.0.113.9", "https://api.doxa.so/agent/identity", { method: "POST", body: "{}" }), set);

    expect(response?.status).toBe(429);
    expect(set.API_PUBLIC_LIMITER.limit).not.toHaveBeenCalled();
  });

  it("uses the OAuth budget for the other OAuth endpoints and the public budget elsewhere", async () => {
    const set = limiters();

    expect(await limitPublicRequest(from("203.0.113.9", "https://api.doxa.so/oauth/token", { method: "POST", body: "x" }), set)).toBeNull();
    expect(await limitPublicRequest(from("203.0.113.9", "https://api.doxa.so/projects"), set)).toBeNull();

    expect(set.API_OAUTH_LIMITER.limit).toHaveBeenCalledTimes(1);
    expect(set.API_PUBLIC_LIMITER.limit).toHaveBeenCalledTimes(1);
  });

  it("does not count GET /me, which the web service sends from one IP", async () => {
    const set = limiters({ API_PUBLIC_LIMITER: limiter(false) });

    expect(await limitPublicRequest(from("10.0.0.5", "https://api.doxa.so/me"), set)).toBeNull();
    expect(set.API_PUBLIC_LIMITER.limit).not.toHaveBeenCalled();
  });
});

// SECURITY REGRESSION GUARDRAIL (SEC-008): one IPv6 client cannot rotate through its /64.
describe("client IP rate-limit key", () => {
  it("keys IPv4 by address and IPv6 by /64 prefix", () => {
    expect(clientIpRateLimitKey("203.0.113.9")).toBe("203.0.113.9");
    expect(clientIpRateLimitKey("2001:db8:abcd:12:1::1")).toBe("2001:db8:abcd:12::/64");
    expect(clientIpRateLimitKey("2001:DB8:ABCD:0012:ffff:ffff:ffff:ffff")).toBe("2001:db8:abcd:12::/64");
    expect(clientIpRateLimitKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clientIpRateLimitKey("::ffff:203.0.113.9")).toBe("0:0:0:0::/64");
  });

  it("keys an IPv4 peer of a dual-stack socket by its IPv4 address", () => {
    const request = asPublicRequest(new Request("http://127.0.0.1:8786/projects"), "::ffff:203.0.113.9", false);
    expect(request.headers.get("cf-connecting-ip")).toBe("203.0.113.9");
  });

  it("does not count CORS preflights or GitHub webhooks", async () => {
    const set = limiters({ API_PUBLIC_LIMITER: limiter(false) });

    const preflight = await limitPublicRequest(from("203.0.113.9", "https://api.doxa.so/projects", { method: "OPTIONS" }), set);
    const webhook = await limitPublicRequest(
      from("140.82.112.1", "https://api.doxa.so/github/webhook", { method: "POST", body: "{}" }),
      set,
    );

    expect(preflight).toBeNull();
    expect(webhook).toBeNull();
    expect(set.API_PUBLIC_LIMITER.limit).not.toHaveBeenCalled();
  });
});
