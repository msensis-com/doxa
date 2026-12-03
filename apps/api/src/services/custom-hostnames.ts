import { resolve4, resolve6, resolveCname } from "node:dns/promises";
import type { DocsDomainProvisioningState } from "../repositories/docs-domains";

/**
 * Custom domains behind Caddy's on-demand TLS. A domain needs no record at a
 * provider: once its DNS points to the docs host, Caddy gets its certificate
 * at the first TLS handshake, after `GET /tls/ask` allows the host name.
 *
 * - `create` records the domain as pending.
 * - `get` checks that the DNS points to the CNAME target: a CNAME to it, or
 *   (for an apex with ALIAS/flattening) the same addresses. The lifecycle's
 *   routing probe then fetches the site over HTTPS, which issues the certificate.
 * - `delete` has nothing to release: the ask endpoint refuses a removed host.
 */
export class CustomHostnameError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface DnsResolver {
  resolveCname(hostname: string): Promise<string[]>;
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
}

const SYSTEM_DNS: DnsResolver = { resolveCname, resolve4, resolve6 };

export const CADDY_PROVIDER = "caddy";

export class CustomHostnamesClient {
  constructor(
    private readonly cnameTarget: string,
    private readonly dns: DnsResolver = SYSTEM_DNS,
  ) {}

  async create(hostname: string): Promise<DocsDomainProvisioningState> {
    return this.get(hostname);
  }

  async get(hostname: string): Promise<DocsDomainProvisioningState> {
    const pointed = await this.pointsToTarget(hostname);
    return {
      provider: CADDY_PROVIDER,
      providerHostnameId: hostname,
      providerStatus: pointed ? "active" : "pending",
      providerSslStatus: null,
      verificationStatus: pointed ? "verified" : "pending",
      ownershipVerification: null,
      ownershipVerificationHttp: null,
      sslValidationRecords: [],
      verificationError: null,
    };
  }

  async delete(_hostname: string): Promise<void> {}

  private async pointsToTarget(hostname: string): Promise<boolean> {
    const cnames = await this.dns.resolveCname(hostname).catch(() => [] as string[]);
    if (cnames.some((cname) => normalize(cname) === this.cnameTarget)) return true;

    const [own, target] = await Promise.all([addresses(this.dns, hostname), addresses(this.dns, this.cnameTarget)]);
    return own.some((address) => target.includes(address));
  }
}

async function addresses(dns: DnsResolver, hostname: string): Promise<string[]> {
  const [v4, v6] = await Promise.all([
    dns.resolve4(hostname).catch(() => [] as string[]),
    dns.resolve6(hostname).catch(() => [] as string[]),
  ]);
  return [...v4, ...v6.map((address) => address.toLowerCase())];
}

function normalize(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, "");
}

/** Null without a CNAME target, as in local development: domains are stored and never verified. */
export function createCustomHostnamesClient(config: { cnameTarget?: string }): CustomHostnamesClient | null {
  const target = config.cnameTarget ? normalize(config.cnameTarget) : "";
  return target ? new CustomHostnamesClient(target) : null;
}
