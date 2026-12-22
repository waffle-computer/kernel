/** Build the pages of both kernels, serve them with cross-origin isolation, and open one in an engine. */
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises"
import type { BrowserContext, Page } from "playwright"
import { buildInto as buildLab } from "../combined/browsers.ts"
import { PROGRAMS, PYTHON_MODULES, SCRATCH } from "../combined/places.ts"
import { ENGINES, type Engine, PLAYWRIGHT, settingsOf } from "../home/browsers.ts"
import { buildBrowserBundle } from "../home/scoreboard/lib/waffle-bundle.ts"

const HERE = import.meta.dir
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
const MAIN_WORKERS = ["fs-worker", "opfs-io-worker", "preview1-worker", "notification-worker", "process-owner-worker"]
const STAND_INS = `${HERE}/stand-ins`
/** What the works read, made by `works-data.ts`. */
export const DATA_FROM = process.env.LAB_WORK_DATA ?? "/work/cache/waffle-redesign/programs-work"
export enum System {
  NEW = "new",
  MAIN = "main",
}

/** `mainRoot` is `packages/waffle` of the checkout to compare with. */
export async function build(out: string, mainRoot = process.env.MAIN_ROOT ?? `${HERE}/../../packages/waffle`): Promise<void> {
  await buildLab(`${out}/new`)
  const page = await Bun.build({ entrypoints: [`${HERE}/lab-page.ts`], outdir: `${out}/new`, naming: "page.js", target: "browser", format: "esm" })
  if (!page.success) throw new AggregateError(page.logs)
  await Bun.write(`${out}/main/page.js`, await buildBrowserBundle(`${HERE}/main-page.ts`, mainRoot))
  for (const name of MAIN_WORKERS) {
    const worker = await buildBrowserBundle(`${mainRoot}/browser/${name}.ts`, mainRoot)
    for (const path of [`${name}.ts`, `browser/${name}.ts`]) await Bun.write(`${out}/main/${path}`, worker)
  }
  await cp(`${mainRoot}/interrupt/wafflify.wasm`, `${out}/main/wafflify.wasm`)
}

export interface Site {
  readonly version: string
  readonly page: Page
  call<T>(op: string, ...args: unknown[]): Promise<T>
  reload(): Promise<void>
  close(): Promise<void>
}
const TYPES: Readonly<Record<string, string>> = { js: "text/javascript", ts: "text/javascript", wasm: "application/wasm", json: "application/json", tgz: "application/octet-stream" }

/** `LAB_DIST` names a build made beforehand. */
export async function openSite(engine: Engine, system: System, dist = process.env.LAB_DIST): Promise<Site> {
  await mkdir(SCRATCH, { recursive: true })
  const scratch = await mkdtemp(`${SCRATCH}/rp-`)
  const root = dist ?? `${scratch}/dist`
  if (!dist) await build(root)
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/") return new Response("<!doctype html><link rel=icon href=data:,><script type=module src=/page.js></script>", { headers: { ...ISOLATED, "content-type": "text/html" } })
      const program = /^\/programs\/([\w.-]+)$/.exec(pathname)?.[1]
      const [, directory = "", name = ""] = /^\/(data|stand-ins)\/([\w.-]+)$/.exec(pathname) ?? []
      const beside: Readonly<Record<string, string>> = { data: `${DATA_FROM}/${name}`, "stand-ins": `${STAND_INS}/${name}` }
      const own = pathname === "/python-stdlib.tgz" ? PYTHON_MODULES : (beside[directory] ?? `${root}/${system}${pathname}`)
      const file = Bun.file(program ? `${PROGRAMS}/${program}` : own)
      if (!(await file.exists())) return new Response("", { status: 404, headers: ISOLATED })
      return new Response(file, { headers: { ...ISOLATED, "content-type": TYPES[pathname.slice(pathname.lastIndexOf(".") + 1)] ?? "" } })
    },
  })
  const playwright = await import(PLAYWRIGHT)
  // OPFS needs a profile on disk in WebKit.
  const context: BrowserContext = await playwright[engine].launchPersistentContext(`${scratch}/profile`, { headless: true, executablePath: ENGINES[engine], ...settingsOf(engine) })
  const page: Page = await context.newPage()
  page.on("pageerror", (error: Error) => console.error(engine, system, "page error", error.message.slice(0, 500)))
  page.on("console", (message: { text(): string }) => console.error(engine, system, "console", message.text().slice(0, 500)))
  const reload = async (): Promise<void> => {
    await page.goto(server.url.href)
    await page.waitForFunction("globalThis.machine && globalThis.crossOriginIsolated")
  }
  await reload()
  return {
    page,
    version: context.browser()?.version() ?? (await page.evaluate("navigator.userAgent")),
    call: (op, ...args) => page.evaluate(([name, rest]: [string, unknown[]]) => (globalThis as unknown as { machine(op: string, ...args: unknown[]): unknown }).machine(name, ...rest), [op, args] as [string, unknown[]]) as Promise<never>,
    reload,
    async close() {
      await context.close()
      server.stop(true)
      await rm(scratch, { recursive: true, force: true })
    },
  }
}
if (import.meta.main) await build(process.argv[2]!)
