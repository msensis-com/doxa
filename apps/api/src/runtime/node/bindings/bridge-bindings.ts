import {
  INTERNAL_KEY_HEADER,
  FORWARD_URL_HEADER,
  bridgeCallPath,
  bridgeFetchPath,
  callRemote,
  type BridgeCallBindingName,
  type BridgeCallMethod,
  type BridgeFetchBindingName,
} from "@doxahq/api-bridge";
import type { DocsCacheInvalidationRpc } from "@doxahq/contracts";
import type { PrerenderQueueRpc } from "@doxahq/contracts/docs-prerender-tasks";
import type { DocsWarmStatus } from "@doxahq/contracts/docs-warm-job";
import type { AgentContainerBinding } from "@doxahq/generation";

export interface BridgeClientConfig {
  /** Base URL of the service on the internal network, for example http://docs:8790. */
  baseUrl: string;
  key: string;
  fetch?: typeof fetch;
}

/**
 * Calls another Doxa service: the docs service (renderer cache, warm status,
 * prerendering) or the worker service (the agent container). The service
 * serves these calls at `/__bridge/*` and checks the internal key.
 */
export class BridgeClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: BridgeClientConfig) {
    this.fetchImpl = config.fetch ?? fetch;
  }

  /**
   * Calls `method` on `binding` in the service, which runs the binding of the
   * same interface, so the result has the type that the interface declares.
   */
  call<Result, B extends BridgeCallBindingName>(binding: B, method: BridgeCallMethod<B>, args: readonly unknown[]): Promise<Result>;
  call(binding: BridgeCallBindingName, method: string, args: readonly unknown[]): Promise<unknown> {
    return callRemote(
      {
        fetch: (request) => this.fetchImpl(request),
        url: new URL(bridgeCallPath(binding, method), this.config.baseUrl).toString(),
        keyHeader: INTERNAL_KEY_HEADER,
        key: this.config.key,
      },
      args,
    );
  }

  /** Sends `request` to a fetch binding of the service, with its method, headers and body. */
  async fetchBinding(binding: BridgeFetchBindingName, request: Request): Promise<Response> {
    const headers = new Headers(request.headers);
    headers.set(INTERNAL_KEY_HEADER, this.config.key);
    headers.set(FORWARD_URL_HEADER, request.url);
    const hasBody = request.body !== null && request.method !== "GET" && request.method !== "HEAD";
    return this.fetchImpl(new URL(bridgeFetchPath(binding), this.config.baseUrl), {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      signal: request.signal,
      // Pass a redirect back unchanged. Following it would send the bridge key along.
      redirect: "manual",
      ...(hasBody ? { duplex: "half" } : {}),
    });
  }
}

export interface ServiceBindings {
  DOCS_CACHE_INVALIDATOR?: DocsCacheInvalidationRpc;
  PRERENDER_QUEUE?: PrerenderQueueRpc;
  AGENT_CONTAINER?: AgentContainerBinding;
}

/**
 * The bindings that other Doxa services serve. A service without a URL
 * leaves its bindings out; the API treats them as optional.
 */
export function createServiceBindings(services: { docs: BridgeClient | null; worker: BridgeClient | null }): ServiceBindings {
  const { docs, worker } = services;
  return {
    ...(docs
      ? {
          DOCS_CACHE_INVALIDATOR: {
            invalidate: (input) => docs.call<void, "DOCS_CACHE_INVALIDATOR">("DOCS_CACHE_INVALIDATOR", "invalidate", [input]),
            syncHostnames: (input) =>
              docs.call<void, "DOCS_CACHE_INVALIDATOR">("DOCS_CACHE_INVALIDATOR", "syncHostnames", [input]),
            getWarmStatus: (input) =>
              docs.call<DocsWarmStatus, "DOCS_CACHE_INVALIDATOR">("DOCS_CACHE_INVALIDATOR", "getWarmStatus", [input]),
          },
          PRERENDER_QUEUE: {
            start: (input) => docs.call("PRERENDER_QUEUE", "start", [input]),
            inspect: (input) => docs.call("PRERENDER_QUEUE", "inspect", [input]),
            collectRender: (input) => docs.call("PRERENDER_QUEUE", "collectRender", [input]),
          },
        }
      : {}),
    ...(worker ? { AGENT_CONTAINER: { fetch: (request) => worker.fetchBinding("AGENT_CONTAINER", request) } } : {}),
  } satisfies ServiceBindings;
}
