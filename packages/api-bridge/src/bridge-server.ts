import {
  BRIDGE_CALL_PATH_PREFIX,
  BRIDGE_FETCH_PATH_PREFIX,
  FORWARD_URL_HEADER,
  INTERNAL_KEY_HEADER,
  isBridgeCallBindingName,
  isBridgeCallMethod,
  isBridgeFetchBindingName,
  parseCallPath,
  type BridgeCallBindingName,
  type BridgeFetchBindingName,
} from "./protocol";
import { serveRemoteCall } from "./remote-call";
import { secretsMatch } from "./shared-secret";

export interface BridgeServerOptions {
  /** INTERNAL_SHARED_SECRET. */
  key: string;
  /** The RPC bindings this service serves, by name. */
  calls?: Partial<Record<BridgeCallBindingName, object>>;
  /** The fetch bindings this service serves, by name. */
  fetches?: Partial<Record<BridgeFetchBindingName, { fetch(request: Request): Promise<Response> }>>;
}

/**
 * Serves `/__bridge/call/*` and `/__bridge/fetch/*`, the other side of the
 * API's `BridgeClient`. Returns null for any other path. A bridge request
 * without the key gets 404, so the routes do not exist for anyone else.
 */
export async function serveBridgeRequest(request: Request, options: BridgeServerOptions): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const isCall = pathname.startsWith(BRIDGE_CALL_PATH_PREFIX);
  const isFetch = pathname.startsWith(BRIDGE_FETCH_PATH_PREFIX);
  if (!isCall && !isFetch) return null;
  if (!secretsMatch(request.headers.get(INTERNAL_KEY_HEADER), options.key)) return notFound();

  if (isCall) {
    const call = parseCallPath(pathname, BRIDGE_CALL_PATH_PREFIX);
    if (!call || !isBridgeCallBindingName(call.target) || !isBridgeCallMethod(call.target, call.method)) return notFound();
    const binding = options.calls?.[call.target] as Record<string, unknown> | undefined;
    if (!binding) return notFound();
    const method = call.method;
    return serveRemoteCall(request, { keyHeader: INTERNAL_KEY_HEADER, key: options.key }, (args) => {
      const fn = binding[method];
      if (typeof fn !== "function") throw new TypeError(`${call.target}.${method} is not a method.`);
      return fn.apply(binding, args);
    });
  }

  const name = pathname.slice(BRIDGE_FETCH_PATH_PREFIX.length);
  const target = isBridgeFetchBindingName(name) ? options.fetches?.[name] : undefined;
  if (!target) return notFound();
  const forwardUrl = request.headers.get(FORWARD_URL_HEADER);
  if (!forwardUrl || !URL.canParse(forwardUrl)) return new Response("Missing forward URL.", { status: 400 });

  const headers = new Headers(request.headers);
  headers.delete(INTERNAL_KEY_HEADER);
  headers.delete(FORWARD_URL_HEADER);
  const hasBody = request.body !== null && request.method !== "GET" && request.method !== "HEAD";
  return target.fetch(
    new Request(forwardUrl, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      signal: request.signal,
      ...(hasBody ? { duplex: "half" } : {}),
    } as RequestInit),
  );
}

function notFound(): Response {
  return new Response("Not found.", { status: 404 });
}
