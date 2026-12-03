import { createDb } from "@doxahq/db";
import type { Env } from "../../env";
import { createDocsNamespaceLookup } from "../../services/docs-namespace";
import { resolveDocsHost } from "../../services/docs-host-resolution";

/** Caddy's on-demand TLS check: `GET /tls/ask?domain=<host>`. */
export const TLS_ASK_PATH = "/tls/ask";

export interface TlsAskDeps {
  /** True when the host serves a docs site now (a published site, preview, or active custom domain). */
  resolvesToSite(hostname: string): Promise<boolean>;
  /** True when a project added the host as a custom domain, verified or not. */
  isCustomDomain(hostname: string): Promise<boolean>;
}

/**
 * Answers Caddy's `ask` before it requests a certificate: 200 for a docs
 * host, 404 for anything else, so a stranger pointing DNS at the server
 * cannot make it request certificates for arbitrary names. A custom domain
 * gets its certificate while still pending: the domain check fetches it over
 * HTTPS, and that first handshake is what issues the certificate.
 */
export function createTlsAskHandler(deps: TlsAskDeps): (request: Request) => Promise<Response> {
  return async (request) => {
    const hostname = normalizeHostname(new URL(request.url).searchParams.get("domain"));
    if (!hostname) return new Response("A valid domain parameter is required.", { status: 400 });
    const allowed = (await deps.isCustomDomain(hostname)) || (await deps.resolvesToSite(hostname));
    return new Response(null, { status: allowed ? 200 : 404 });
  };
}

export function tlsAskDepsFromEnv(env: Env): TlsAskDeps {
  const namespace = createDocsNamespaceLookup(createDb(env));
  return {
    resolvesToSite: async (hostname) => (await resolveDocsHost(env, hostname)) !== null,
    isCustomDomain: (hostname) => namespace.hasCustomHostname(hostname),
  };
}

function normalizeHostname(value: string | null): string | null {
  const hostname = value?.trim().toLowerCase().replace(/\.$/, "");
  if (!hostname || hostname.length > 253) return null;
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(hostname) ? hostname : null;
}
