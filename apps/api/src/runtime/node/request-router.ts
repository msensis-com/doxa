import {
  DOCS_CHAT_PATH,
  DOCS_RESOLVER_PATH_PREFIX,
  EDGE_ONLY_HEADERS,
  INTERNAL_KEY_HEADER,
  INTERNAL_PATH_PREFIX,
  RPC_PATH_PREFIX,
  secretsMatch,
} from "@doxahq/api-bridge";
import type { Env } from "../../env";
import type { ScopedFetch } from "../../http/request-scope";
import { TLS_ASK_PATH } from "./tls-ask";

const HEALTH_PATH = "/health";

/** The largest request body the server accepts (Bun.serve `maxRequestBodySize`), as the edge allowed. */
export const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;

/** Headers that a client can set to claim a client IP. The router sets the real one. */
const CLIENT_IP_CLAIMS = ["cf-connecting-ip", "cf-ipcountry", "x-real-ip", "x-forwarded-for"] as const;

export type Handler = (request: Request) => Promise<Response>;

export interface RequestRouterDeps {
  env: Env;
  /** INTERNAL_SHARED_SECRET: the key of the internal routes under `/__`. */
  internalKey: string;
  /** The public API. */
  api: ScopedFetch;
  rpc: Handler;
  /** The docs chat answer stream, for the docs service. */
  docsChat: Handler;
  /** The docs host resolver, for the docs service. It gets the path after the prefix. */
  docsResolver: Handler;
  /** Caddy's on-demand TLS check (`tls-ask.ts`). It is public: Caddy cannot send a key. */
  tlsAsk?: Handler;
  /** The MCP server, on its own host name. */
  mcp?: { host: string; fetch: Handler };
  /** Answers 429 for a client over its budget, else null (see `public-rate-limit.ts`). */
  limitPublic?: (request: Request) => Promise<Response | null>;
  /**
   * Read the client IP from X-Forwarded-For and the public URL from
   * X-Forwarded-Proto and Host. Only for a server that the reverse proxy alone reaches.
   */
  trustProxy: boolean;
  createExecutionContext(): ExecutionContext;
}

/**
 * Routes every request of the API service:
 *
 * - `GET /health`: a fixed answer, for the container health check.
 * - `GET /tls/ask`: Caddy's on-demand TLS check.
 * - `/__*`: internal routes, only with the internal key. Without it they do
 *   not exist (404), so a public client learns nothing about them.
 * - the MCP host name: the MCP server.
 * - everything else: the public API, rate limited per client IP.
 *
 * `peerIp` is the address of the TCP peer: the client, or the reverse proxy.
 */
export function createRequestRouter(deps: RequestRouterDeps): (request: Request, peerIp: string | null) => Promise<Response> {
  return async (request, peerIp) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === HEALTH_PATH) {
      return Response.json({ ok: true, service: "doxa-api" });
    }

    if (deps.tlsAsk && request.method === "GET" && url.pathname === TLS_ASK_PATH) return deps.tlsAsk(request);

    if (url.pathname.startsWith(INTERNAL_PATH_PREFIX)) {
      if (!secretsMatch(request.headers.get(INTERNAL_KEY_HEADER), deps.internalKey)) return notFound();
      if (url.pathname.startsWith(RPC_PATH_PREFIX)) return deps.rpc(request);
      if (url.pathname === DOCS_CHAT_PATH) return deps.docsChat(request);
      if (url.pathname.startsWith(DOCS_RESOLVER_PATH_PREFIX)) {
        const inner = new URL(url);
        inner.pathname = `/${url.pathname.slice(DOCS_RESOLVER_PATH_PREFIX.length)}`;
        return deps.docsResolver(new Request(inner, request));
      }
      return notFound();
    }

    const publicRequest = asPublicRequest(request, peerIp, deps.trustProxy);
    if (deps.mcp && new URL(publicRequest.url).host === deps.mcp.host) return deps.mcp.fetch(publicRequest);

    const limited = await deps.limitPublic?.(publicRequest);
    if (limited) return limited;
    return deps.api(publicRequest, deps.env, deps.createExecutionContext());
  };
}

/**
 * The request as the API code expects it: the public URL, the client IP
 * under `cf-connecting-ip` (the header Better Auth and the limits read), and
 * no internal header that a client sent.
 */
export function asPublicRequest(request: Request, peerIp: string | null, trustProxy: boolean): Request {
  const headers = new Headers(request.headers);
  const forwarded = trustProxy ? firstForwardedFor(headers.get("x-forwarded-for")) : null;
  const clientIp = unmapIpv4(forwarded ?? peerIp);
  const url = trustProxy ? forwardedUrl(request.url, headers) : request.url;
  for (const name of [...EDGE_ONLY_HEADERS, ...CLIENT_IP_CLAIMS]) headers.delete(name);
  if (clientIp) headers.set("cf-connecting-ip", clientIp);

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  return new Request(url, {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: request.redirect,
    signal: request.signal,
    ...(hasBody ? { duplex: "half" } : {}),
  });
}

/**
 * The client of a request that came through the reverse proxy: the first
 * X-Forwarded-For entry. Caddy replaces the header that a client sends
 * unless the client is a trusted proxy, so the first entry is the client.
 */
function firstForwardedFor(value: string | null): string | null {
  const first = value?.split(",")[0]?.trim();
  return first ? first : null;
}

/**
 * A dual-stack socket reports an IPv4 peer as `::ffff:a.b.c.d`. The rate
 * limits key IPv6 by /64, so unmapped, every IPv4 client would share one budget.
 */
function unmapIpv4(ip: string | null): string | null {
  const mapped = ip?.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  return mapped ? mapped[1]! : ip;
}

/** The URL the client asked for: the proxy's scheme and Host, the request's path. */
function forwardedUrl(requestUrl: string, headers: Headers): string {
  const url = new URL(requestUrl);
  const proto = headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (proto === "https" || proto === "http") url.protocol = `${proto}:`;
  const host = headers.get("x-forwarded-host") ?? headers.get("host");
  const parsed = host?.match(/^([a-z0-9.-]+)(?::(\d+))?$/i);
  if (parsed) {
    // `url.host = "name"` keeps the old port, so set both parts.
    url.hostname = parsed[1]!;
    url.port = parsed[2] ?? "";
  }
  return url.toString();
}

function notFound(): Response {
  return new Response("Not found.", { status: 404 });
}
