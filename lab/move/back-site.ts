/** One origin and one browser profile for the pages of both kernels, which are open one after the other. */
import { mkdtemp, readdir, rm } from "node:fs/promises"
import type { BrowserContext, Page } from "playwright"
import { PROGRAMS, SCRATCH } from "../combined/places.ts"
import { ENGINES, type Engine, PLAYWRIGHT, settingsOf } from "../home/browsers.ts"
import { System } from "../programs/site.ts"

/** Both have files of the same names, so nothing may stay in the browser's cache. */
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cache-Control": "no-store" }
const TYPES: Readonly<Record<string, string>> = { js: "text/javascript", ts: "text/javascript", wasm: "application/wasm", json: "application/json" }
const PAGE = "<!doctype html><link rel=icon href=data:,><script type=module src=/page.js></script>"

export interface Both {
  readonly version: string
  /** Opens the page of a kernel in place of the one that is open. */
  change(to: System): Promise<void>
  call<T>(op: string, ...args: unknown[]): Promise<T>
  close(): Promise<void>
}
/** All programs by the hash of their bytes. */
async function byHash(): Promise<ReadonlyMap<string, string>> {
  const names = (await readdir(PROGRAMS)).filter((name) => name.endsWith(".wasm"))
  return new Map(await Promise.all(names.map(async (name) => [new Bun.CryptoHasher("sha256").update(await Bun.file(`${PROGRAMS}/${name}`).bytes()).digest("hex"), name] as const)))
}
/** `newer` names the files that the release with the new kernel has instead of some programs. */
export async function openBoth(engine: Engine, dist: string, newer: Readonly<Record<string, string>>): Promise<Both> {
  const scratch = await mkdtemp(`${SCRATCH}/move-back-`)
  const hashes = await byHash()
  let system = System.MAIN
  const programOf = (name: string): string => (system === System.NEW ? (newer[name] ?? name) : name)
  const pathOf = (pathname: string): string => {
    const [, directory, name = ""] = /^\/(programs|by-hash)\/([\w.-]+)$/.exec(pathname) ?? []
    if (directory === "programs") return `${PROGRAMS}/${programOf(name)}`
    return directory === "by-hash" ? `${PROGRAMS}/${hashes.get(name) ?? "none"}` : `${dist}/${system}${pathname}`
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/") return new Response(PAGE, { headers: { ...HEADERS, "content-type": "text/html" } })
      const path = pathOf(pathname)
      const file = Bun.file(path)
      if (!(await file.exists())) return new Response("", { status: 404, headers: HEADERS })
      return new Response(file, { headers: { ...HEADERS, "content-type": TYPES[path.slice(path.lastIndexOf(".") + 1)] ?? "" } })
    },
  })
  const playwright = await import(PLAYWRIGHT)
  // OPFS needs a profile on disk in WebKit.
  const context: BrowserContext = await playwright[engine].launchPersistentContext(`${scratch}/profile`, { headless: true, executablePath: ENGINES[engine], ...settingsOf(engine) })
  const page: Page = await context.newPage()
  page.on("pageerror", (error: Error) => console.error(engine, system, "page error", error.message.slice(0, 500)))
  page.on("console", (message: { text(): string }) => console.error(engine, system, "console", message.text().slice(0, 500)))
  return {
    version: context.browser()?.version() ?? (await page.evaluate("navigator.userAgent")),
    async change(to) {
      await page.goto("about:blank")
      system = to
      await page.goto(server.url.href)
      await page.waitForFunction("globalThis.back && globalThis.crossOriginIsolated")
    },
    call: (op, ...args) => page.evaluate(([name, rest]: [string, unknown[]]) => (globalThis as unknown as { back(op: string, ...args: unknown[]): unknown }).back(name, ...rest), [op, args] as [string, unknown[]]) as Promise<never>,
    async close() {
      await context.close()
      server.stop(true)
      await rm(scratch, { recursive: true, force: true })
    },
  }
}
