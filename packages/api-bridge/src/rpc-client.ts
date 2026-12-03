import { INTERNAL_KEY_HEADER, rpcPath } from "./protocol";
import { callRemote, type FetchLike } from "./remote-call";

export interface RpcClientOptions {
  /** Base URL of the service that serves `/__rpc/*`, for example http://api:8786. */
  baseUrl: string;
  /** INTERNAL_SHARED_SECRET. */
  key: string;
  /** The entrypoint name, for example `InternalApi`. */
  entrypoint: string;
  fetch?: FetchLike;
}

/**
 * A client of one API entrypoint: each method call becomes one `/__rpc`
 * call, as a Workers service binding made one RPC call. Only the methods
 * that the server lists answer; others fail with the server's 404.
 */
export function createRpcClient<T extends object>(options: RpcClientOptions): T {
  const base = options.baseUrl.replace(/\/+$/, "");
  const fetcher: FetchLike = options.fetch ?? ((request) => fetch(request));
  return new Proxy({} as T, {
    get(_target, property) {
      // `then` must stay undefined, or awaiting the client would call it.
      if (typeof property !== "string" || property === "then") return undefined;
      return (...args: unknown[]) =>
        callRemote(
          { fetch: fetcher, url: `${base}${rpcPath(options.entrypoint, property)}`, keyHeader: INTERNAL_KEY_HEADER, key: options.key },
          args,
        );
    },
  });
}
