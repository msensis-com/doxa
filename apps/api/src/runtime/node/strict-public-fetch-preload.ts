import { installStrictPublicFetch } from "./strict-public-fetch";

// Loaded first (bunfig.toml `preload` of apps/server), so the guard and the
// compatibility flag exist before the OAuth provider module loads and reads
// the flag. STRICT_PUBLIC_FETCH is "false" only in local development;
// config.ts reads the same variable. The other Doxa services and the origins
// in STRICT_PUBLIC_FETCH_ALLOW (for example a private search cluster) stay
// reachable.
if (process.env.STRICT_PUBLIC_FETCH !== "false") {
  const internal = [process.env.DOCS_SERVICE_URL, process.env.WORKER_SERVICE_URL];
  const extra = (process.env.STRICT_PUBLIC_FETCH_ALLOW ?? "").split(/[\s,]+/);
  installStrictPublicFetch([...internal, ...extra].filter((origin): origin is string => Boolean(origin && URL.canParse(origin))));
}
