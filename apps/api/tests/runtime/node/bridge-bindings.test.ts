import { describe, expect, it } from "vitest";
import { INTERNAL_KEY_HEADER, serveRemoteCall } from "@doxahq/api-bridge";
import { BridgeClient, createServiceBindings } from "../../../src/runtime/node/bindings/bridge-bindings";

const KEY = "b".repeat(40);

/** A docs service that answers each bridge call with `answer` and records the paths. */
function bridgeTo(answer: (args: unknown[]) => unknown) {
  const paths: string[] = [];
  const client = new BridgeClient({
    baseUrl: "http://docs:8790",
    key: KEY,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      paths.push(new URL(request.url).pathname);
      return serveRemoteCall(request, { keyHeader: INTERNAL_KEY_HEADER, key: KEY }, answer);
    },
  });
  const bindings = createServiceBindings({ docs: client, worker: null });
  return { bindings: { DOCS_CACHE_INVALIDATOR: bindings.DOCS_CACHE_INVALIDATOR! }, paths };
}

describe("docs service cache binding", () => {
  it("reads the warm status from the docs service", async () => {
    const status = { siteId: "site-1", releaseId: null, startedAt: null, finishedAt: null, pools: [] };
    const { bindings, paths } = bridgeTo((args) => (args[0] as { siteId: string }).siteId === "site-1" ? status : null);

    await expect(bindings.DOCS_CACHE_INVALIDATOR.getWarmStatus?.({ siteId: "site-1" })).resolves.toEqual(status);
    expect(paths).toEqual(["/__bridge/call/DOCS_CACHE_INVALIDATOR/getWarmStatus"]);
  });

  it("throws the service's error, for a service without the method", async () => {
    const { bindings } = bridgeTo(() => {
      throw new TypeError("DOCS_CACHE_INVALIDATOR.getWarmStatus is not a method.");
    });

    await expect(bindings.DOCS_CACHE_INVALIDATOR.getWarmStatus?.({ siteId: "site-1" })).rejects.toThrow(/not a method/);
  });
});

describe("createServiceBindings", () => {
  it("leaves out the bindings of a service without a URL", () => {
    expect(createServiceBindings({ docs: null, worker: null })).toEqual({});
  });
});
