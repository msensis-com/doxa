import { plugin } from "bun";
import * as cloudflareEmail from "./cloudflare-email";
import * as cloudflareWorkers from "./cloudflare-workers";

/**
 * Serves `cloudflare:*` imports from the Bun shims, as virtual modules. Load
 * it with `--preload` (or bunfig.toml `preload`) before any module imports them.
 */
plugin({
  name: "doxa-cloudflare-modules",
  setup(build) {
    build.module("cloudflare:workers", () => ({ exports: { ...cloudflareWorkers }, loader: "object" }));
    build.module("cloudflare:email", () => ({ exports: { ...cloudflareEmail }, loader: "object" }));
  },
});
