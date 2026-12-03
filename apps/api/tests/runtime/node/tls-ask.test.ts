import { describe, expect, it, vi } from "vitest";
import { createTlsAskHandler } from "../../../src/runtime/node/tls-ask";

const ask = (domain: string) => new Request(`http://api:8786/tls/ask?domain=${encodeURIComponent(domain)}`);

describe("Caddy TLS ask", () => {
  const deps = {
    resolvesToSite: vi.fn(async (hostname: string) => hostname === "acme.doxa.page"),
    isCustomDomain: vi.fn(async (hostname: string) => hostname === "docs.acme.dev"),
  };
  const handler = createTlsAskHandler(deps);

  it("allows docs hosts and custom domains, also pending ones", async () => {
    expect((await handler(ask("acme.doxa.page"))).status).toBe(200);
    expect((await handler(ask("Docs.Acme.Dev."))).status).toBe(200);
  });

  // A stranger who points DNS at the server must not make it request certificates.
  it("refuses any other host name", async () => {
    expect((await handler(ask("random.example.com"))).status).toBe(404);
  });

  it("refuses a missing or malformed domain without a lookup", async () => {
    deps.resolvesToSite.mockClear();
    deps.isCustomDomain.mockClear();
    for (const domain of ["", "not a host", "a/b.example.com", "x".repeat(300) + ".com", "localhost"]) {
      expect((await handler(ask(domain))).status, domain).toBe(400);
    }
    expect(await handler(new Request("http://api:8786/tls/ask"))).toHaveProperty("status", 400);
    expect(deps.resolvesToSite).not.toHaveBeenCalled();
    expect(deps.isCustomDomain).not.toHaveBeenCalled();
  });
});
