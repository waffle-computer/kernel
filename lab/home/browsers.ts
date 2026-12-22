/** Build the lab, serve it with cross-origin isolation, and open it in one engine. */
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"

const HERE = import.meta.dir
const PROGRAMS = "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43"
const PLAYWRIGHT = "/work/projects/platform/node_modules/.bun/playwright-core@1.63.0/node_modules/playwright-core/index.mjs"
const CACHE = "/work/cache/ms-playwright"
export const ENGINES = {
  chromium: `${CACHE}/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`,
  firefox: `${CACHE}/firefox-1572/firefox/firefox`,
  webkit: `${CACHE}/webkit-2388/pw_run.sh`,
} as const
export type Engine = keyof typeof ENGINES
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }

export interface Lab {
  readonly engine: Engine
  readonly version: string
  call<T>(op: string, ...args: unknown[]): Promise<T>
  /** A fresh page and Worker. */
  reload(): Promise<void>
  close(): Promise<void>
}

export async function openLab(engine: Engine): Promise<Lab> {
  const out = await mkdtemp("/work/tmp/waffle-home-")
  const built = await Bun.build({ entrypoints: [`${HERE}/page.ts`, `${HERE}/worker.ts`], outdir: out, target: "browser", format: "esm" })
  if (!built.success) throw new Error(built.logs.join("\n"))
  const files: Record<string, string> = {
    "/page.js": `${out}/page.js`,
    "/worker.js": `${out}/worker.js`,
    "/wafflify.wasm": `${HERE}/../../packages/waffle/dist/interrupt/wafflify.wasm`,
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/") return new Response("<!doctype html><script type=module src=/page.js></script>", { headers: { ...ISOLATED, "content-type": "text/html" } })
      const program = /^\/programs\/([\w.-]+)$/.exec(pathname)?.[1]
      const path = program ? `${PROGRAMS}/${program}` : files[pathname]
      return path ? new Response(Bun.file(path), { headers: ISOLATED }) : new Response("", { status: 404 })
    },
  })
  const playwright = await import(PLAYWRIGHT)
  const browser = await playwright[engine].launch({ executablePath: ENGINES[engine] })
  const page = await browser.newPage()
  page.on("pageerror", (error: Error) => console.error("page error", error.message))
  page.on("console", (message: { text(): string }) => console.error("console", message.text()))
  const reload = async (): Promise<void> => {
    await page.goto(server.url.href)
    await page.waitForFunction("globalThis.lab && globalThis.crossOriginIsolated")
  }
  await reload()
  return {
    engine,
    version: browser.version(),
    call: (op, ...args) => page.evaluate(([name, rest]: [string, unknown[]]) => (globalThis as unknown as { lab(op: string, ...args: unknown[]): unknown }).lab(name, ...rest), [op, args]),
    reload,
    async close() {
      await browser.close()
      server.stop(true)
      await rm(out, { recursive: true, force: true })
    },
  }
}

export const load = (): string => loadavg()[0]!.toFixed(1)
export function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[sorted.length >> 1]!
}
export function percentile(values: readonly number[], share: number): number {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!
}
