/** Serves main's runtime and one page that uses it. Its own files are not changed. */
import { join, resolve } from "node:path"
import { buildBrowserBundle, resolveWafflePackageRoot } from "../../home/scoreboard/lib/waffle-bundle.ts"

const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
const WORKERS = ["fs-worker", "opfs-io-worker", "preview1-worker", "notification-worker", "process-owner-worker"]
const PAGE = "/js/page.js"

/** `programs` has `costs.wasm` and its receipt, `costs.json`. */
export async function serveMain(checkout: string, programs: string): Promise<{ readonly url: string; stop(): void }> {
  const root = resolveWafflePackageRoot(checkout)
  const made = new Map<string, Uint8Array>([[PAGE, await buildBrowserBundle(resolve(import.meta.dir, "main-page.ts"), root)]])
  for (const name of WORKERS) {
    const worker = await buildBrowserBundle(join(root, `browser/${name}.ts`), root)
    for (const path of [`/${name}.ts`, `/browser/${name}.ts`]) made.set(path, worker)
  }
  const typeOf = (path: string): string => (path.endsWith(".wasm") ? "application/wasm" : "text/javascript")
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/") return new Response(`<!doctype html><link rel=icon href=data:,><script type=module src=${PAGE}></script>`, { headers: { ...ISOLATED, "content-type": "text/html" } })
      const program = /^\/main-programs\/(costs\.(?:wasm|json))$/.exec(pathname)?.[1]
      const body = program ? Bun.file(`${programs}/${program}`) : pathname === "/js/wafflify.wasm" ? Bun.file(`${root}/interrupt/wafflify.wasm`) : made.get(pathname)
      if (!body) return new Response("", { status: 404 })
      return new Response(body as BodyInit, { headers: { ...ISOLATED, "content-type": typeOf(pathname) } })
    },
  })
  return { url: server.url.href, stop: () => void server.stop(true) }
}
