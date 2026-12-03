import { describe, expect, it, vi } from "vitest";
import { Agent, request } from "undici";
import { Redis } from "ioredis";
import { BackgroundTasks } from "../../../src/runtime/node/background-tasks";
import { ValkeyKvNamespace } from "@doxahq/platform/storage";
import { readApiVars, readServerConfig } from "../../../src/runtime/node/config";
import {
  BLOCKED_ADDRESS_CODE,
  createPublicOnlyConnector,
  createStrictPublicFetch,
  isPublicAddress,
} from "../../../src/runtime/node/strict-public-fetch";

const STRONG = "s".repeat(40);

describe("BackgroundTasks", () => {
  it("waits for tasks, also tasks that a task adds", async () => {
    const tasks = new BackgroundTasks();
    const done: string[] = [];
    const context = tasks.createExecutionContext();

    context.waitUntil(
      (async () => {
        await Promise.resolve();
        context.waitUntil(new Promise<void>((resolve) => setTimeout(() => (done.push("child"), resolve()), 10)));
        done.push("parent");
      })(),
    );
    await tasks.settled();

    expect(done).toEqual(["parent", "child"]);
    expect(tasks.size).toBe(0);
  });

  it("logs a failed task and keeps going", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const tasks = new BackgroundTasks();

    tasks.track(Promise.reject(new Error("boom")));
    await tasks.settled();

    expect(error).toHaveBeenCalledWith("A background task failed.", expect.any(Error));
    error.mockRestore();
  });

  it("stops waiting at the drain timeout", async () => {
    const tasks = new BackgroundTasks();
    tasks.track(new Promise(() => {}));

    await expect(tasks.drain(20)).resolves.toBe(false);
    expect(tasks.size).toBe(1);
  });
});

describe("ValkeyKvNamespace", () => {
  it("accepts only namespace names that are safe inside a hash tag", () => {
    const valkey = new Redis({ lazyConnect: true });

    expect(() => new ValkeyKvNamespace(valkey, "auth")).not.toThrow();
    expect(() => new ValkeyKvNamespace(valkey, "test-1")).not.toThrow();
    for (const namespace of ["", "Auth", "a}b", "{auth}", "a:b", "1auth"]) {
      expect(() => new ValkeyKvNamespace(valkey, namespace), namespace).toThrow(/lowercase letters/);
    }
    valkey.disconnect();
  });
});

describe("server config", () => {
  const base = {
    INTERNAL_SHARED_SECRET: STRONG,
    VALKEY_URL: "redis://valkey:6379",
    S3_ENDPOINT: "http://silo:9000",
    S3_BUCKET: "doxa-docs",
    S3_ACCESS_KEY_ID: "id",
    S3_SECRET_ACCESS_KEY: "secret",
    BUNQUEUE_TOKEN: "broker-token",
  };

  it("reads the settings with safe defaults", () => {
    expect(readServerConfig(base)).toEqual({
      host: "127.0.0.1",
      port: 8786,
      internalKey: STRONG,
      valkeyUrl: "redis://valkey:6379",
      docsBucket: {
        endpoint: "http://silo:9000",
        bucket: "doxa-docs",
        accessKeyId: "id",
        secretAccessKey: "secret",
        region: undefined,
      },
      broker: { host: "127.0.0.1", port: 6789, token: "broker-token" },
      docsService: undefined,
      workerService: undefined,
      trustProxy: false,
      pgPoolMax: 20,
      shutdownGraceMs: 110_000,
      strictPublicFetch: true,
    });
  });

  it("fails start-up on a weak key or a missing storage setting", () => {
    expect(() => readServerConfig({ ...base, INTERNAL_SHARED_SECRET: "short" })).toThrow(/INTERNAL_SHARED_SECRET/);
    expect(() => readServerConfig({ ...base, S3_BUCKET: undefined })).toThrow();
    expect(() => readServerConfig({ ...base, BUNQUEUE_TOKEN: undefined })).toThrow();
    expect(() => readServerConfig({ ...base, SHUTDOWN_GRACE_MS: "200000" })).toThrow();
  });

  it("listens on loopback unless HOST names another IP address", () => {
    expect(readServerConfig({ ...base, HOST: "0.0.0.0" }).host).toBe("0.0.0.0");
    expect(readServerConfig({ ...base, HOST: "::1" }).host).toBe("::1");
    for (const host of ["localhost", "evil.example", "0.0.0.0:8786", ""]) {
      expect(() => readServerConfig({ ...base, HOST: host }), host).toThrow();
    }
  });

  it("reads the service URLs and trusts the proxy only when told to", () => {
    const config = readServerConfig({
      ...base,
      DOCS_SERVICE_URL: "http://docs:8790",
      WORKER_SERVICE_URL: "http://worker:8791",
      TRUST_PROXY: "true",
      STRICT_PUBLIC_FETCH: "false",
    });
    expect(config.docsService).toEqual({ baseUrl: "http://docs:8790" });
    expect(config.workerService).toEqual({ baseUrl: "http://worker:8791" });
    expect(config.trustProxy).toBe(true);
    expect(config.strictPublicFetch).toBe(false);
  });
});

describe("API vars", () => {
  const required = {
    BETTER_AUTH_SECRET: "secret",
    BETTER_AUTH_URL: "https://api.doxa.so",
    GOOGLE_CLIENT_ID: "g",
    GOOGLE_CLIENT_SECRET: "g",
    GITHUB_CLIENT_ID: "h",
    GITHUB_CLIENT_SECRET: "h",
    DATABASE_URL: "postgresql://localhost/doxa",
    WEB_ORIGIN: "https://doxa.so",
  };

  it("keeps server-only settings out of the API env", () => {
    const vars = readApiVars({
      ...required,
      INTERNAL_SHARED_SECRET: "o".repeat(40),
      S3_SECRET_ACCESS_KEY: "secret",
      BUNQUEUE_TOKEN: "broker-token",
      HOST: "127.0.0.1",
      WEB_ORIGIN: "https://doxa.so",
    });

    for (const name of ["INTERNAL_SHARED_SECRET", "S3_SECRET_ACCESS_KEY", "BUNQUEUE_TOKEN", "HOST"]) {
      expect(name in vars, name).toBe(false);
    }
    expect(vars.WEB_ORIGIN).toBe("https://doxa.so");
  });

  it("keeps string variables and drops other values", () => {
    const vars = readApiVars({ ...required, WEB_ORIGIN: "https://doxa.so", DOCS_BUCKET: { binding: true } });

    expect(vars.WEB_ORIGIN).toBe("https://doxa.so");
    expect("DOCS_BUCKET" in vars).toBe(false);
  });

  it("rejects a missing secret and an unknown generation mode", () => {
    expect(() => readApiVars({ ...required, BETTER_AUTH_SECRET: "" })).toThrow();
    // SECURITY REGRESSION GUARDRAIL (SEC-035): a production origin refuses development flags.
    for (const flag of [
      { LOCAL_DEV_USER_ID: "local-dev-user" },
      { ALLOW_INTERNAL_HTTP: "true" },
      { DEV_ADMIN_ENABLED: "true" },
      { ALLOW_INSECURE_GITHUB_WEBHOOKS: "true" },
      { LOCAL_GITHUB_TOKEN: "ghp_local" },
    ]) {
      expect(() => readApiVars({ ...required, NODE_ENV: "production", ...flag })).toThrow(/Development flags/);
      expect(() => readApiVars({ ...required, NODE_ENV: "production", DOXA_RUNTIME_ENVIRONMENT: "development", ...flag })).not.toThrow();
      expect(() => readApiVars({ ...required, ...flag })).not.toThrow();
    }
    expect(() => readApiVars({ ...required, NODE_ENV: "production", ALLOW_INTERNAL_HTTP: "false" })).not.toThrow();
    // SECURITY REGRESSION GUARDRAIL (SEC-020): no WEB_ORIGIN, no start.
    const { WEB_ORIGIN: _webOrigin, ...withoutWebOrigin } = required;
    expect(() => readApiVars(withoutWebOrigin)).toThrow();
    expect(() => readApiVars({ ...required, GENERATION_MODE: "fast" })).toThrow();
  });
});

describe("strict public fetch", () => {
  it.each([
    ["8.8.8.8", true],
    ["104.16.0.1", true],
    ["2606:4700::1111", true],
    ["127.0.0.1", false],
    ["10.1.2.3", false],
    ["172.31.0.1", false],
    ["192.168.1.1", false],
    ["169.254.170.2", false],
    ["169.254.169.254", false],
    ["100.64.0.1", false],
    ["0.0.0.0", false],
    ["::1", false],
    ["fd00::1", false],
    ["fe80::1", false],
    ["::ffff:127.0.0.1", false],
    ["::ffff:8.8.8.8", true],
    ["::ffff:7f00:1", false],
    ["::ffff:a9fe:aa02", false],
    ["::ffff:808:808", true],
    ["64:ff9b::7f00:1", false],
    ["2002:7f00:1::1", false],
    ["::7f00:1", false],
    ["not-an-ip", false],
  ])("treats %s as public: %s", (address, expected) => {
    expect(isPublicAddress(address)).toBe(expected);
  });

  it("refuses a connection to a loopback IP and to a name that resolves to one", async () => {
    const dispatcher = new Agent({ connect: createPublicOnlyConnector() });
    try {
      for (const url of ["http://127.0.0.1:65530/", "http://[::1]:65530/", "http://localhost:65530/"]) {
        const failure = await request(url, { dispatcher }).catch((cause: unknown) => cause);
        expect(failure, url).toMatchObject({ code: BLOCKED_ADDRESS_CODE });
      }
    } finally {
      await dispatcher.close();
    }
  });
});

// SECURITY: Bun's fetch is not undici, so the Bun guard wraps fetch itself.
describe("strict public fetch on Bun", () => {
  const sent: string[] = [];
  const upstream = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push(request.url);
    if (request.url === "https://public.example/redirect") {
      return new Response(null, { status: 302, headers: { location: "http://internal.example/admin" } });
    }
    return new Response("ok");
  };
  const lookup = async (hostname: string) =>
    ({ "public.example": ["93.184.216.34"], "internal.example": ["10.0.0.5"], "mixed.example": ["93.184.216.34", "127.0.0.1"] })[hostname] ?? [];
  const strict = createStrictPublicFetch(upstream as typeof fetch, ["http://docs:8788"], lookup);

  it("fetches a public host and an allowed service origin", async () => {
    sent.length = 0;
    await expect((await strict("https://public.example/x")).text()).resolves.toBe("ok");
    await expect((await strict("http://docs:8788/__bridge/call/X/y", { method: "POST" })).text()).resolves.toBe("ok");
  });

  it("refuses private literals and names with any private answer, before sending", async () => {
    sent.length = 0;
    for (const url of ["http://127.0.0.1:8786/__rpc/x", "http://[::ffff:7f00:1]/", "http://169.254.170.2/v2/credentials", "http://internal.example/", "http://mixed.example/"]) {
      await expect(strict(url), url).rejects.toThrow(/not a public address/);
    }
    expect(sent).toEqual([]);
  });

  it("checks every redirect hop, so a public URL cannot redirect inside", async () => {
    sent.length = 0;
    await expect(strict("https://public.example/redirect")).rejects.toThrow(/not a public address/);
    expect(sent).toEqual(["https://public.example/redirect"]);
  });

  it("returns a redirect unchanged when the caller asks for manual redirects", async () => {
    const response = await strict("https://public.example/redirect", { redirect: "manual" });
    expect(response.status).toBe(302);
  });
});
