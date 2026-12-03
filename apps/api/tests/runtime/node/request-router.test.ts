import { describe, expect, it, vi } from "vitest";

// The Bun services serve cloudflare:workers from the platform shim. The tests do the same.
vi.mock("cloudflare:workers", () => import("@doxahq/platform/runtime/cloudflare-workers"));
import {
  API_ENTRYPOINT_METHODS,
  CLIENT_COUNTRY_HEADER,
  CLIENT_IP_HEADER,
  DOCS_CHAT_CONTEXT_HEADER,
  DOCS_CHAT_PATH,
  INTERNAL_KEY_HEADER,
  ORIGIN_KEY_HEADER,
  PUBLIC_URL_HEADER,
  callRemote,
  rpcPath,
} from "@doxahq/api-bridge";
import type { Env } from "../../../src/env";
import { BackgroundTasks } from "../../../src/runtime/node/background-tasks";
import { createCronTick } from "../../../src/runtime/node/cron";
import { asPublicRequest, createRequestRouter } from "../../../src/runtime/node/request-router";
import { API_ENTRYPOINTS, createRpcHandler, type EntrypointClasses } from "../../../src/runtime/node/rpc-handler";

const KEY = "o".repeat(40);
const ORIGIN = "http://127.0.0.1:8786";
const env = {} as Env;

/** Entrypoint classes that record their calls. */
function recordingEntrypoints() {
  const calls: { entrypoint: string; method: string; args: unknown[] }[] = [];
  const make = (entrypoint: string) =>
    class {
      constructor(
        readonly ctx: ExecutionContext,
        readonly env: Env,
      ) {}
      addJobEvent(...args: unknown[]) {
        calls.push({ entrypoint, method: "addJobEvent", args });
        return { at: new Date(0), args };
      }
      validateToken() {
        throw new TypeError("Token expired.");
      }
    };
  const entrypoints: EntrypointClasses = {
    InternalApi: make("InternalApi"),
    PrerenderTaskApi: make("PrerenderTaskApi"),
    OAuthTokenValidator: make("OAuthTokenValidator"),
    AgentActionsApi: make("AgentActionsApi"),
    EmailDeliveryApi: make("EmailDeliveryApi"),
  };
  return { calls, entrypoints };
}

function routerWith(overrides: Partial<Parameters<typeof createRequestRouter>[0]> = {}) {
  const tasks = new BackgroundTasks();
  const { calls, entrypoints } = recordingEntrypoints();
  const api = vi.fn(async (request: Request) =>
    Response.json({ url: request.url, ip: request.headers.get("cf-connecting-ip") }),
  );
  const docsChat = vi.fn(async (request: Request) => Response.json({ context: request.headers.get(DOCS_CHAT_CONTEXT_HEADER) }));
  const docsResolver = vi.fn(async (request: Request) => Response.json({ path: new URL(request.url).pathname }));
  const router = createRequestRouter({
    env,
    internalKey: KEY,
    api,
    rpc: createRpcHandler({ env, internalKey: KEY, createExecutionContext: () => tasks.createExecutionContext(), entrypoints }),
    docsChat,
    docsResolver,
    trustProxy: false,
    createExecutionContext: () => tasks.createExecutionContext(),
    ...overrides,
  });
  const handler = (request: Request, peerIp: string | null = "198.51.100.7") => router(request, peerIp);
  return { handler, api, docsChat, docsResolver, calls, tasks };
}

describe("health", () => {
  it("answers GET /health itself, whatever headers it carries", async () => {
    const { handler, api } = routerWith();

    const response = await handler(
      new Request(`${ORIGIN}/health`, { headers: { [PUBLIC_URL_HEADER]: "https://api.doxa.so/x", [CLIENT_IP_HEADER]: "1.2.3.4" } }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, service: "doxa-api" });
    expect(api).not.toHaveBeenCalled();
  });
});

describe("internal routes", () => {
  it("do not exist without the internal key, and never reach the API", async () => {
    const { handler, api, docsChat, docsResolver } = routerWith();

    for (const request of [
      new Request(`${ORIGIN}/__rpc/InternalApi/addJobEvent`, { method: "POST" }),
      new Request(`${ORIGIN}${DOCS_CHAT_PATH}`, { method: "POST", headers: { [INTERNAL_KEY_HEADER]: "x".repeat(40) } }),
      new Request(`${ORIGIN}/__docs-resolver/resolve`, { headers: { [ORIGIN_KEY_HEADER]: KEY } }),
      new Request(`${ORIGIN}/__unknown`, { headers: { [INTERNAL_KEY_HEADER]: KEY } }),
    ]) {
      expect((await handler(request)).status).toBe(404);
    }
    expect(api).not.toHaveBeenCalled();
    expect(docsChat).not.toHaveBeenCalled();
    expect(docsResolver).not.toHaveBeenCalled();
  });

  it("give the docs resolver the path after its prefix", async () => {
    const { handler } = routerWith();

    const response = await handler(new Request(`${ORIGIN}/__docs-resolver/hosts/acme.doxa.page`, { headers: { [INTERNAL_KEY_HEADER]: KEY } }));

    await expect(response.json()).resolves.toEqual({ path: "/hosts/acme.doxa.page" });
  });
});

describe("public requests", () => {
  it("reach the API with the peer as the client IP when no proxy is trusted", async () => {
    const { handler } = routerWith();

    const response = await handler(
      new Request(`${ORIGIN}/me?x=1`, { headers: { "x-forwarded-for": "6.6.6.6", "cf-connecting-ip": "6.6.6.6" } }),
    );

    await expect(response.json()).resolves.toEqual({ url: `${ORIGIN}/me?x=1`, ip: "198.51.100.7" });
  });

  it("take the client IP and public URL from a trusted proxy", async () => {
    const { handler } = routerWith({ trustProxy: true });

    const response = await handler(
      new Request(`${ORIGIN}/me?x=1`, {
        headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.2", "x-forwarded-proto": "https", "x-forwarded-host": "api.doxa.so" },
      }),
      "10.0.0.2",
    );

    await expect(response.json()).resolves.toEqual({ url: "https://api.doxa.so/me?x=1", ip: "203.0.113.9" });
  });

  it("drop internal headers and client IP claims", () => {
    const request = asPublicRequest(
      new Request(`${ORIGIN}/projects`, {
        method: "POST",
        body: "{}",
        headers: {
          [INTERNAL_KEY_HEADER]: KEY,
          [ORIGIN_KEY_HEADER]: KEY,
          [CLIENT_COUNTRY_HEADER]: "DE",
          "x-real-ip": "6.6.6.6",
          "cf-ipcountry": "DE",
          "content-type": "application/json",
        },
      }),
      "198.51.100.7",
      false,
    );

    expect(request.headers.get(INTERNAL_KEY_HEADER)).toBeNull();
    expect(request.headers.get(ORIGIN_KEY_HEADER)).toBeNull();
    expect(request.headers.get(CLIENT_COUNTRY_HEADER)).toBeNull();
    expect(request.headers.get("x-real-ip")).toBeNull();
    expect(request.headers.get("cf-ipcountry")).toBeNull();
    expect(request.headers.get("cf-connecting-ip")).toBe("198.51.100.7");
    expect(request.headers.get("content-type")).toBe("application/json");
  });

  it("ignore a forwarded host that is not a host name", () => {
    const request = asPublicRequest(
      new Request(`${ORIGIN}/me`, { headers: { "x-forwarded-host": "evil.example/@x", "x-forwarded-proto": "javascript" } }),
      null,
      true,
    );

    expect(request.url).toBe(`${ORIGIN}/me`);
  });

  it("answer 429 without calling the API when the client is over its budget", async () => {
    const { handler, api } = routerWith({ limitPublic: async () => new Response("Too many requests.", { status: 429 }) });

    expect((await handler(new Request(`${ORIGIN}/projects`))).status).toBe(429);
    expect(api).not.toHaveBeenCalled();
  });

  it("go to the MCP server on its host name, and not through the API limits", async () => {
    const limitPublic = vi.fn(async () => null);
    const mcp = vi.fn(async () => new Response("mcp"));
    const { handler, api } = routerWith({ mcp: { host: "mcp.doxa.so", fetch: mcp }, limitPublic, trustProxy: true });

    const response = await handler(new Request(`${ORIGIN}/mcp`, { headers: { "x-forwarded-host": "mcp.doxa.so" } }), "10.0.0.2");

    await expect(response.text()).resolves.toBe("mcp");
    expect(api).not.toHaveBeenCalled();
    expect(limitPublic).not.toHaveBeenCalled();
  });
});

describe("RPC route", () => {
  const callThrough = (handler: (request: Request) => Promise<Response>, entrypoint: string, method: string, args: unknown[]) =>
    callRemote({ fetch: handler, url: `${ORIGIN}${rpcPath(entrypoint, method)}`, keyHeader: INTERNAL_KEY_HEADER, key: KEY }, args);

  it("calls the method on a new entrypoint instance and returns its value", async () => {
    const { handler, calls } = routerWith();

    const result = await callThrough((r) => handler(r), "InternalApi", "addJobEvent", ["job-1", { type: "queued", at: new Date(5) }]);

    expect(result).toEqual({ at: new Date(0), args: ["job-1", { type: "queued", at: new Date(5) }] });
    expect(calls).toEqual([{ entrypoint: "InternalApi", method: "addJobEvent", args: ["job-1", { type: "queued", at: new Date(5) }] }]);
  });

  it("throws the method's error at the caller", async () => {
    const { handler } = routerWith();

    await expect(callThrough((r) => handler(r), "OAuthTokenValidator", "validateToken", ["mcp", "t"])).rejects.toMatchObject({
      name: "TypeError",
      message: "Token expired.",
    });
  });

  it("refuses methods that are not listed, also inherited ones", async () => {
    const { handler } = routerWith();

    for (const path of ["/__rpc/InternalApi/constructor", "/__rpc/InternalApi/toString", "/__rpc/Nope/addJobEvent"]) {
      const response = await handler(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { [INTERNAL_KEY_HEADER]: KEY } }));
      expect(response.status).toBe(404);
    }
  });
});

describe("cron tick", () => {
  const holdLock = async (_env: Env, work: () => Promise<void>) => (await work(), true);

  it("runs the jobs of a tick and waits for their work", async () => {
    const tasks = new BackgroundTasks();
    let finished = false;
    const runJobs = vi.fn((_time: number, _env: Env, context: ExecutionContext) => {
      context.waitUntil(Promise.resolve().then(() => (finished = true)));
    });
    const tick = createCronTick({ env, tasks, runJobs, withLock: holdLock });

    await expect(tick(1_700_000_000_000)).resolves.toBe("ran");

    expect(runJobs).toHaveBeenCalledWith(1_700_000_000_000, env, expect.anything());
    expect(finished).toBe(true);
  });

  it("skips a tick while the previous one runs", async () => {
    const tasks = new BackgroundTasks();
    let finish = () => {};
    const tick = createCronTick({
      env,
      tasks,
      runJobs: (_time, _env, context) => context.waitUntil(new Promise<void>((resolve) => (finish = resolve))),
      withLock: holdLock,
    });

    const first = tick(1);
    await Promise.resolve();
    await expect(tick(2)).resolves.toBe("skipped: previous tick still running");
    finish();
    await expect(first).resolves.toBe("ran");
  });

  it("does not run the jobs when another process holds the lock", async () => {
    const runJobs = vi.fn();
    const tick = createCronTick({ env, tasks: new BackgroundTasks(), runJobs, withLock: async () => false });

    await expect(tick(1)).resolves.toBe("skipped: another process holds the lock");
    expect(runJobs).not.toHaveBeenCalled();
  });
});

describe("API entrypoints", () => {
  it("list every public method of each entrypoint class", () => {
    for (const [name, entrypoint] of Object.entries(API_ENTRYPOINTS)) {
      const methods = Object.getOwnPropertyNames(entrypoint.prototype).filter(
        (method) => method !== "constructor" && !isPrivateHelper(name, method),
      );
      expect([...methods].sort(), name).toEqual([...API_ENTRYPOINT_METHODS[name as keyof typeof API_ENTRYPOINT_METHODS]].sort());
    }
  });
});

/** TypeScript `private` methods exist at run time. These are not RPC methods. */
function isPrivateHelper(entrypoint: string, method: string): boolean {
  return (entrypoint === "PrerenderTaskApi" && method === "repository") || (entrypoint === "AgentActionsApi" && method === "handler");
}

describe("docs chat path", () => {
  const context = JSON.stringify({ siteId: "s", versionId: "v", hostname: "acme.doxa.page", clientKey: "1.2.3.4" });

  it("reaches the docs chat handler only with the internal key", async () => {
    const { handler, docsChat, api } = routerWith();
    const unkeyed = await handler(new Request(`${ORIGIN}${DOCS_CHAT_PATH}`, { method: "POST", headers: { [DOCS_CHAT_CONTEXT_HEADER]: context } }));
    expect(unkeyed.status).toBe(404);
    expect(docsChat).not.toHaveBeenCalled();

    const keyed = await handler(
      new Request(`${ORIGIN}${DOCS_CHAT_PATH}`, { method: "POST", headers: { [INTERNAL_KEY_HEADER]: KEY, [DOCS_CHAT_CONTEXT_HEADER]: context } }),
    );
    await expect(keyed.json()).resolves.toEqual({ context });
    expect(api).not.toHaveBeenCalled();
  });

  // SECURITY: a public request cannot carry a chat context into an API route.
  it("drops the chat context header from public requests", async () => {
    const { handler, api } = routerWith();
    await handler(new Request(`${ORIGIN}/me`, { headers: { [INTERNAL_KEY_HEADER]: KEY, [DOCS_CHAT_CONTEXT_HEADER]: context } }));
    const forwarded = api.mock.calls[0]![0] as Request;
    expect(forwarded.headers.has(DOCS_CHAT_CONTEXT_HEADER)).toBe(false);
  });
});
