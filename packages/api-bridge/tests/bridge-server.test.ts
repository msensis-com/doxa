import { describe, expect, it, vi } from "vitest";
import { FORWARD_URL_HEADER, INTERNAL_KEY_HEADER, callRemote, serveBridgeRequest } from "../src";

const KEY = "k".repeat(40);

describe("serveBridgeRequest", () => {
  const container = { fetch: vi.fn(async (request: Request) => Response.json({ url: request.url, key: request.headers.get(INTERNAL_KEY_HEADER), body: await request.text() })) };
  const invalidator = { invalidate: vi.fn(async (input: { siteId: string }) => `done ${input.siteId}`) };
  const serve = (request: Request) =>
    serveBridgeRequest(request, { key: KEY, calls: { DOCS_CACHE_INVALIDATOR: invalidator }, fetches: { AGENT_CONTAINER: container } });

  it("leaves other paths to the service", async () => {
    expect(await serve(new Request("http://worker/health"))).toBeNull();
  });

  it("calls a listed binding method", async () => {
    const value = await callRemote(
      { fetch: async (request) => (await serve(request))!, url: "http://docs/__bridge/call/DOCS_CACHE_INVALIDATOR/invalidate", keyHeader: INTERNAL_KEY_HEADER, key: KEY },
      [{ siteId: "s1" }],
    );
    expect(value).toBe("done s1");
  });

  it("forwards a fetch to the forward URL without the key", async () => {
    const response = await serve(
      new Request("http://worker/__bridge/fetch/AGENT_CONTAINER", {
        method: "POST",
        body: "{}",
        headers: { [INTERNAL_KEY_HEADER]: KEY, [FORWARD_URL_HEADER]: "https://agent-container.internal/generate/stream" },
      }),
    );
    await expect(response!.json()).resolves.toEqual({ url: "https://agent-container.internal/generate/stream", key: null, body: "{}" });
  });

  it("answers 404 without the key, for an unlisted method, and for a binding this service lacks", async () => {
    container.fetch.mockClear();
    for (const request of [
      new Request("http://worker/__bridge/fetch/AGENT_CONTAINER", { method: "POST", headers: { [FORWARD_URL_HEADER]: "https://x/" } }),
      new Request("http://docs/__bridge/call/DOCS_CACHE_INVALIDATOR/constructor", { method: "POST", headers: { [INTERNAL_KEY_HEADER]: KEY } }),
      new Request("http://docs/__bridge/call/PRERENDER_QUEUE/start", { method: "POST", headers: { [INTERNAL_KEY_HEADER]: KEY } }),
    ]) {
      expect((await serve(request))!.status).toBe(404);
    }
    expect(container.fetch).not.toHaveBeenCalled();
  });
});
