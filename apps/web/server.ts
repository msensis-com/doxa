import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

import { withSecurityHeaders } from "./config/security-headers.js"
import server from "./dist/server/server.js"
import { looksSignedIn } from "./src/lib/auth/session-cookie.ts"
import { isMarketingPath } from "./src/lib/marketing/marketing-paths.ts"

/**
 * The web service on Bun: the prerendered pages and built files from
 * `dist/client`, with the rules of `dist/client/_headers`, and the TanStack
 * Start server for everything else. It does what the Cloudflare assets
 * binding and `worker.js` did.
 */
const CLIENT_DIR = path.resolve(import.meta.dir, "dist/client")
const HEADER_RULES = parseHeadersFile(readFileSync(path.join(CLIENT_DIR, "_headers"), "utf8"))

const port = Number(process.env.PORT ?? 3001)
const hostname = process.env.HOST ?? "127.0.0.1"

const listener = Bun.serve({
  hostname,
  port,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (request.method === "GET" && pathname === "/health") return Response.json({ ok: true, service: "doxa-web" })

    // A visitor who looks signed in gets a server render of a marketing page,
    // with the Dashboard button; everyone else gets the prerendered page.
    if (isMarketingPath(pathname)) {
      if (!looksSignedIn(request.headers.get("cookie"))) {
        const page = staticResponse(request)
        if (page) return page
      }
      return withSecurityHeaders(personal(await server.fetch(request)))
    }

    return staticResponse(request) ?? withSecurityHeaders(await server.fetch(request))
  },
})
console.log(`doxa-web listening on http://${listener.hostname}:${listener.port}`)

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void listener.stop().then(() => process.exit(0))
  })
}

/** The built file or prerendered page of a GET or HEAD request, or null. */
function staticResponse(request: Request): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null
  const { pathname, search } = new URL(request.url)
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (decoded.includes("\0") || decoded === "/_headers") return null

  // `drop-trailing-slash`: /about/ redirects to /about, which serves about/index.html.
  if (decoded.length > 1 && decoded.endsWith("/")) {
    return fileFor(decoded.slice(0, -1)) ? redirect(`${pathname.replace(/\/+$/, "")}${search}`) : null
  }

  const file = fileFor(decoded)
  if (!file) return null
  const headers = new Headers(rulesFor(pathname))
  const body = Bun.file(file)
  if (body.type) headers.set("Content-Type", body.type)
  return new Response(request.method === "HEAD" ? null : body, { headers })
}

/** The file that serves `pathname`, if it exists inside the client directory. */
function fileFor(pathname: string): string | null {
  const candidates = pathname === "/" ? ["index.html"] : [pathname, `${pathname}.html`, `${pathname}/index.html`]
  for (const candidate of candidates) {
    const file = path.resolve(CLIENT_DIR, `.${path.posix.normalize(`/${candidate}`)}`)
    if (!file.startsWith(`${CLIENT_DIR}${path.sep}`)) continue
    if (existsSync(file) && statSync(file).isFile()) return file
  }
  return null
}

function redirect(location: string): Response {
  return new Response(null, { status: 307, headers: rulesFor(location, { Location: location }) })
}

/** A page rendered for one visitor must not be stored in a shared cache. */
function personal(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set("Cache-Control", "private, no-store")
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

interface HeaderRule {
  pattern: RegExp
  headers: [string, string][]
}

/**
 * The rules of a Cloudflare `_headers` file: a path pattern (`*` matches
 * anything) followed by indented `Name: value` lines. Every matching rule applies.
 */
function parseHeadersFile(text: string): HeaderRule[] {
  const rules: HeaderRule[] = []
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue
    if (!/^\s/.test(line)) {
      const source = line.trim().split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")
      rules.push({ pattern: new RegExp(`^${source}$`), headers: [] })
      continue
    }
    const separator = line.indexOf(":")
    const rule = rules.at(-1)
    if (rule && separator > 0) rule.headers.push([line.slice(0, separator).trim(), line.slice(separator + 1).trim()])
  }
  return rules
}

function rulesFor(pathname: string, initial: Record<string, string> = {}): Headers {
  const headers = new Headers(initial)
  for (const rule of HEADER_RULES) {
    if (!rule.pattern.test(pathname)) continue
    for (const [name, value] of rule.headers) headers.set(name, value)
  }
  return headers
}
