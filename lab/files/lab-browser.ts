/** What every browser run of this folder needs: the engines, the bundled page with its Workers, and a profile on disk. */
import { dlopen, FFIType } from "bun:ffi"
import { open, readdir } from "node:fs/promises"
import { basename, join } from "node:path"
import type { BrowserContext, Page } from "playwright"
import { CHECKED, noteMisuse } from "./checked.ts"

const BROWSERS = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/work/cache/ms-playwright"
/** A list made by `tree-list.ts`. */
const TREE = process.env.LAB_TREE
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
  const built = await Bun.build({ entrypoints, target: "browser", format: "esm", minify: true, define: CHECKED })
  if (!built.success) throw new AggregateError(built.logs, "bundle")
  return new Map(await Promise.all(built.outputs.map(async (o) => [`/${basename(o.path)}`, new Uint8Array(await o.arrayBuffer())] as const)))
}
/** A page that starts nothing. It has the same origin as the lab, and so the same OPFS. */
const EMPTY = "empty"
/** `port` keeps the origin, and so its OPFS, the same over two servers. */
export async function serve(page: string, port = 0): Promise<Bun.Server<undefined>> {
  const scripts = await bundle(page)
  return Bun.serve({
    port, hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/") return new Response(`<!doctype html><title>lab</title><script type="module" src="/${page}-page.js"></script>`, { headers: { ...HEADERS, "content-type": "text/html" } })
      if (path === `/${EMPTY}`) return new Response("<!doctype html><title>empty</title>", { headers: { ...HEADERS, "content-type": "text/html" } })
      if (path === "/clear") return new Response("", { headers: { ...HEADERS, "Clear-Site-Data": '"storage"' } })
      if (path === "/tree.json" && TREE) return new Response(Bun.file(TREE), { headers: { ...HEADERS, "content-type": "application/json" } })
      const script = scripts.get(path)
      if (script) return new Response(script as Uint8Array<ArrayBuffer>, { headers: { ...HEADERS, "content-type": "text/javascript" } })
      if (/^\/[a-z0-9]+\.wasm$/.test(path)) return new Response(Bun.file(PROGRAMS + path), { headers: { ...HEADERS, "content-type": "application/wasm" } })
      return new Response("", { status: 404, headers: HEADERS })
    },
  })
}
/** Else Playwright's Firefox notes a stack for every promise, which nobody's own Firefox does. */
const FIREFOX_PREFS = { "javascript.options.asyncstack": false }
const DONT_NEED = 4
/** Linux: take what files under `profile` have on the disk out of memory, so that the next read goes to the disk. */
export async function forgetCache(profile: string): Promise<void> {
  const libc = dlopen("libc.so.6", { posix_fadvise: { args: [FFIType.i32, FFIType.i64, FFIType.i64, FFIType.i32], returns: FFIType.i32 } })
  for (const entry of await readdir(profile, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = await open(join(entry.parentPath, entry.name)).catch(() => undefined)
    if (!file) continue
    libc.symbols.posix_fadvise(file.fd, 0n, 0n, DONT_NEED)
    await file.close()
  }
  libc.close()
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
  // Whoever stops this script stops the browser too, but only after the stored files are gone.
  const signals = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }
  return type.launchPersistentContext(profile, { headless: true, ...signals, ...at, firefoxUserPrefs: FIREFOX_PREFS, env: { ...process.env, ...env } as Record<string, string>, timeout: 60_000 })
}

type Root = FileSystemDirectoryHandle & { keys(): AsyncIterable<string> }
const storedNames = (tab: Page): Promise<string[]> =>
  tab.evaluate(async () => {
    const names: string[] = []
    for await (const name of ((await navigator.storage.getDirectory()) as Root).keys()) names.push(name)
    return names
  })
const ORIGINS_TRIED = 8
/**
 * A server whose origin has nothing stored. On a Mac, WebKit keeps OPFS outside the profile, in a folder named after
 * the origin, and a port that is free now may have been another program's before. What is there is not ours to touch.
 */
export async function serveUnused(page: string, context: BrowserContext): Promise<Bun.Server<undefined>> {
  const tab = context.pages()[0] ?? (await context.newPage())
  for (let tried = 0; tried < ORIGINS_TRIED; tried++) {
    const server = await serve(page)
    await tab.goto(server.url.href + EMPTY)
    if ((await storedNames(tab)).length === 0) return server
    server.stop(true)
  }
  throw new Error(`${ORIGINS_TRIED} origins in a row had files of somebody else`)
}

const LOOK_AGAIN_MS = 250
/** The names that are gone now. A file that some Worker still holds open cannot go yet. */
const removeNames = (tab: Page, names: readonly string[]): Promise<string[]> =>
  tab.evaluate(async (stored) => {
    const root = await navigator.storage.getDirectory()
    const gone: string[] = []
    for (const name of stored) await root.removeEntry(name, { recursive: true }).then(() => gone.push(name), () => undefined)
    return gone
  }, names)

export interface Removal { readonly removed: readonly string[]; readonly left: readonly string[] }
const REMOVAL_MS = 8000
/** Delete what this run stored at `url`, one name after another. What cannot go is named in `left`. */
async function removeStored(context: BrowserContext, url: string): Promise<Removal> {
  const tab = await context.newPage()
  // Workers of the lab page may still hold files open.
  for (const other of context.pages()) if (other !== tab) await other.close()
  await tab.goto(url + EMPTY)
  const removed = new Set<string>()
  const end = performance.now() + REMOVAL_MS
  let left: string[] = []
  // Until nothing is there twice in a row: a Worker that is still ending may make its file after the first look.
  for (let clean = 0; clean < 2 && performance.now() < end; await Bun.sleep(LOOK_AGAIN_MS)) {
    left = await storedNames(tab)
    clean = left.length === 0 ? clean + 1 : 0
    for (const name of await removeNames(tab, left)) removed.add(name)
  }
  return { removed: Array.from(removed), left }
}
const END_LIMIT_MS = 15_000
const limited = <T>(work: Promise<T>): Promise<T> => Promise.race([work, Bun.sleep(END_LIMIT_MS).then(() => Promise.reject(new Error("took too long")))])
const end = (context: BrowserContext): Promise<void> => limited(context.close()).catch(() => undefined)
/** End the browser and leave nothing stored, however the run went. When that fails, a new browser tries once more. */
export async function closeClean(context: BrowserContext, url: string, again: () => Promise<BrowserContext>): Promise<Removal> {
  const first = await limited(removeStored(context, url)).catch((): Removal => ({ removed: [], left: ["unknown"] }))
  await end(context)
  if (first.left.length === 0) return first
  const fresh = await again()
  const second = await limited(removeStored(fresh, url)).catch((error: Error): Removal => ({ removed: [], left: [`unknown: ${error.message}`] }))
  await end(fresh)
  return { removed: first.removed.concat(second.removed), left: second.left }
}

export async function limitChromium(context: BrowserContext, tab: Page, origin: string, quotaMiB: number): Promise<void> {
  const session = await context.newCDPSession(tab)
  await session.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: quotaMiB * 2 ** 20 })
}
/** The page, ready to run `lab(arg)`. What it logs goes to `log`. */
export async function openLab(context: BrowserContext, url: string, log: string[]): Promise<Page> {
  const tab = context.pages()[0] ?? (await context.newPage())
  tab.on("console", (m) => { if (log.length < 50) log.push(m.text().slice(0, 500)) })
  tab.on("pageerror", (e) => {
    noteMisuse(e.message)
    log.push(`pageerror ${e.message}`)
  })
  await tab.goto(url)
  await tab.waitForFunction("typeof lab === 'function'", undefined, { timeout: 20_000 })
  return tab
}
export const callLab = <T>(tab: Page, arg: unknown): Promise<T> =>
  tab.evaluate((a) => (globalThis as unknown as { lab: (a: unknown) => Promise<unknown> }).lab(a), arg) as Promise<T>
