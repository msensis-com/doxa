import { describe, expect, it } from "vitest";
import { CustomHostnamesClient, createCustomHostnamesClient, type DnsResolver } from "../../src/services/custom-hostnames";

function dns(records: { cname?: Record<string, string[]>; a?: Record<string, string[]>; aaaa?: Record<string, string[]> }): DnsResolver {
  const lookup = (table: Record<string, string[]> | undefined) => async (name: string) => {
    const found = table?.[name];
    if (!found) throw Object.assign(new Error("queryA ENODATA"), { code: "ENODATA" });
    return found;
  };
  return { resolveCname: lookup(records.cname), resolve4: lookup(records.a), resolve6: lookup(records.aaaa) };
}

const TARGET = "cname.doxa.page";

describe("CustomHostnamesClient", () => {
  it("verifies a domain whose CNAME points at the target", async () => {
    const client = new CustomHostnamesClient(TARGET, dns({ cname: { "docs.acme.dev": ["CNAME.doxa.page."] } }));

    await expect(client.get("docs.acme.dev")).resolves.toMatchObject({
      provider: "caddy",
      providerHostnameId: "docs.acme.dev",
      verificationStatus: "verified",
    });
  });

  it("verifies an apex domain that resolves to the target's addresses", async () => {
    const client = new CustomHostnamesClient(
      TARGET,
      dns({ a: { "acme.dev": ["203.0.113.10"], [TARGET]: ["203.0.113.10"] }, aaaa: { [TARGET]: ["2001:db8::1"] } }),
    );

    await expect(client.get("acme.dev")).resolves.toMatchObject({ verificationStatus: "verified" });
  });

  it("keeps a domain pending while its DNS points elsewhere or nowhere", async () => {
    const client = new CustomHostnamesClient(
      TARGET,
      dns({ cname: { "docs.acme.dev": ["acme.netlify.app"] }, a: { [TARGET]: ["203.0.113.10"], "docs.acme.dev": ["198.51.100.1"] } }),
    );

    await expect(client.get("docs.acme.dev")).resolves.toMatchObject({ verificationStatus: "pending", providerStatus: "pending" });
    await expect(client.create("new.acme.dev")).resolves.toMatchObject({ verificationStatus: "pending" });
  });

  it("is off without a CNAME target", () => {
    expect(createCustomHostnamesClient({})).toBeNull();
    expect(createCustomHostnamesClient({ cnameTarget: " " })).toBeNull();
    expect(createCustomHostnamesClient({ cnameTarget: "Cname.Doxa.Page." })).toBeInstanceOf(CustomHostnamesClient);
  });
});
