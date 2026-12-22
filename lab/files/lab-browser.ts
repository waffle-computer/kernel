/** What every browser run of this folder needs: the engines, the bundled page with its Workers, and a profile on disk. */
import { readdir } from "node:fs/promises"
import { basename, join } from "node:path"
import type { BrowserContext, Page } from "playwright"

const BROWSERS = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/work/cache/ms-playwright"
const PROGRAMS = process.env.LAB_PROGRAMS ?? "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43"
const pw = await import("playwright")
const ENGINES = {
  chromium: { type: pw.chromium, path: `${BROWSERS}/${process.env.LAB_CHROMIUM ?? "chromium_headless_shell-1260"}/chrome-headless-shell-linux64/chrome-headless-shell` },
  firefox: { type: pw.firefox, path: `${BROWSERS}/firefox-1572/firefox/firefox` },
  webkit: { type: pw.webkit, path: `${BROWSERS}/webkit-2388/pw_run.sh` },
} as const
export type Engine = keyof typeof ENGINES
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" }

async function bundle(page: string): Promise<Map<string, Uint8Array>> {
  const bench = join(import.meta.dir, "src/bench")
  const wanted = (f: string): boolean => f === `${page}-page.ts` || (f.endsWith("-worker.ts") && (f.startsWith(`${page}-`) || f.startsWith("lab-")))
  const entrypoints = (await readdir(bench)).filter(wanted).map((f) => join(bench, f))
  const built = await Bun.build({ entrypoints, target: "browser", format: "esm", minify: true })
  if (!built.success) throw new AggregateError(built.logs, "bundle")
  return new Map(await Promise.all(built.outputs.map(async (o) => [`/${basename(o.path)}`, new Uint8Array(await o.arrayBuffer())] as const)))
}
/** `port` keeps the origin, and so its OPFS, the same over two servers. */
export async function serve(page: string, port = 0): Promise<Bun.Server<undefined>> {
  const scripts = await bundle(page)
  return Bun.serve({
    port, hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/") return new Response(`<!doctype html><title>lab</title><script type="module" src="/${page}-page.js"></script>`, { headers: { ...HEADERS, "content-type": "text/html" } })
      const script = scripts.get(path)
      if (script) return new Response(script as Uint8Array<ArrayBuffer>, { headers: { ...HEADERS, "content-type": "text/javascript" } })
      if (/^\/[a-z0-9]+\.wasm$/.test(path)) return new Response(Bun.file(PROGRAMS + path), { headers: { ...HEADERS, "content-type": "application/wasm" } })
      return new Response("", { status: 404, headers: HEADERS })
    },
  })
}
/** Firefox gives one site a fifth of what all may use. */
const FIREFOX_SHARE = 5
/** `quotaMiB` limits what the page may store, where the engine has a way to say so. */
export async function launch(engine: Engine, profile: string, env: Record<string, string> = {}, quotaMiB?: number): Promise<BrowserContext> {
  const { type, path } = ENGINES[engine]
  // On the Mac the cached engines are the ones this Playwright asks for.
  const at = process.platform === "linux" ? { executablePath: path } : {}
  // Playwright sets preferences after the start, and by then Firefox has chosen its limit.
  if (quotaMiB && engine === "firefox") await Bun.write(join(profile, "user.js"), `user_pref("dom.quotaManager.temporaryStorage.fixedLimit", ${quotaMiB * FIREFOX_SHARE * 1024});\n`)
  return type.launchPersistentContext(profile, { headless: true, ...at, env: { ...process.env, ...env } as Record<string, string>, timeout: 60_000 })
}
export async function limitChromium(context: BrowserContext, tab: Page, origin: string, quotaMiB: number): Promise<void> {
  const session = await context.newCDPSession(tab)
  await session.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: quotaMiB * 2 ** 20 })
}
/** The page, ready to run `lab(arg)`. What it logs goes to `log`. */
export async function openLab(context: BrowserContext, url: string, log: string[]): Promise<Page> {
  const tab = context.pages()[0] ?? (await context.newPage())
  tab.on("console", (m) => { if (log.length < 50) log.push(m.text().slice(0, 500)) })
  tab.on("pageerror", (e) => log.push(`pageerror ${e.message}`))
  await tab.goto(url)
  await tab.waitForFunction("typeof lab === 'function'", undefined, { timeout: 20_000 })
  return tab
}
export const callLab = <T>(tab: Page, arg: unknown): Promise<T> =>
  tab.evaluate((a) => (globalThis as unknown as { lab: (a: unknown) => Promise<unknown> }).lab(a), arg) as Promise<T>
