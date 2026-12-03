import { describe, expect, it } from "vitest";
import { INTERNAL_KEY_HEADER, createRpcClient, serveRemoteCall } from "../src";

const KEY = "k".repeat(40);

describe("createRpcClient", () => {
  it("sends each method call to its /__rpc path with the internal key", async () => {
    const paths: string[] = [];
    const client = createRpcClient<{ addJobEvent(id: string, event: { at: Date }): Promise<{ ok: string }> }>({
      baseUrl: "http://api:8786/",
      key: KEY,
      entrypoint: "InternalApi",
      fetch: async (request) => {
        paths.push(new URL(request.url).pathname);
        return serveRemoteCall(request, { keyHeader: INTERNAL_KEY_HEADER, key: KEY }, (args) => ({ ok: (args[0] as string).toUpperCase() }));
      },
    });

    await expect(client.addJobEvent("job-1", { at: new Date(1) })).resolves.toEqual({ ok: "JOB-1" });
    expect(paths).toEqual(["/__rpc/InternalApi/addJobEvent"]);
  });

  it("is not a thenable, so it can be awaited or returned from an async function", async () => {
    const client = createRpcClient<object>({ baseUrl: "http://api:8786", key: KEY, entrypoint: "InternalApi" });
    await expect(Promise.resolve(client)).resolves.toBe(client);
  });
});
