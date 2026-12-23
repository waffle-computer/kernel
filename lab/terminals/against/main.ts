/** Builds main's runtime and a page for it, serves them and opens them in one engine. */
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import type { Page } from "playwright"
import { ENGINES, type Engine, PLAYWRIGHT, settingsOf } from "../../home/browsers.ts"
import { ADDED_GUESTS, GUESTS, SCRATCH } from "../../combined/places.ts"
import { buildBrowserBundle, resolveWafflePackageRoot } from "../../home/scoreboard/lib/waffle-bundle.ts"
import type { MainProgram } from "./main-page.ts"

/** A checkout of main in which `bun install` has run. */
const CHECKOUT = process.env.LAB_MAIN ?? "/work/worktrees/waffle/redesign-terminals-main"
/** Released programs with the receipts that main wants. */
const RELEASED = process.env.LAB_RELEASED ?? "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43"
const WANTED = ["bash", "cat", "clear", "cp", "curl", "dash", "echo", "env", "git", "git-remote-http", "head", "ls", "mkdir", "rm", "seq", "sha256sum", "sort", "wc", "which"]
const WORKERS = ["fs-worker", "opfs-io-worker", "preview1-worker", "notification-worker", "process-owner-worker"]
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }

export interface MainLab {
  readonly version: string
  call<T>(op: string, ...args: unknown[]): Promise<T>
  /** Run a function of the script in the page. */
  run<T>(work: () => T): Promise<T>
  reload(): Promise<void>
  close(): Promise<void>
}
let built: Promise<Map<string, Blob>> | undefined
async function build(): Promise<Map<string, Blob>> {
  const root = resolveWafflePackageRoot(CHECKOUT)
  const files = new Map<string, Blob>()
  const script = (bytes: Uint8Array): Blob => new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "text/javascript" })
  await Promise.all([
    buildBrowserBundle(`${import.meta.dir}/main-page.ts`, root).then((bytes) => void files.set("/page.js", script(bytes))),
    ...WORKERS.map(async (name) => {
      const body = script(await buildBrowserBundle(`${root}/browser/${name}.ts`, root))
      for (const path of [`/${name}.ts`, `/browser/${name}.ts`, `/${name}.js`]) files.set(path, body)
    }),
  ])
  files.set("/wafflify.wasm", Bun.file(`${root}/interrupt/wafflify.wasm`))
  const { programs } = (await Bun.file(`${RELEASED}/manifest.json`).json()) as { programs: MainProgram[] }
  const wanted = programs.filter(({ id }) => WANTED.includes(id)).map(({ id, path, aliases, prepared }) => ({ id, path, aliases, prepared }))
  for (const { id } of wanted) files.set(`/main/${id}.wasm`, Bun.file(`${RELEASED}/${id}.wasm`))
  for (const id of ADDED_GUESTS) {
    files.set(`/main/${id}.wasm`, Bun.file(`${GUESTS}/${id}.wasm`))
    wanted.push({ id, path: `/usr/bin/${id}`, aliases: [], prepared: await Bun.file(`${GUESTS}/${id}.wasm.json`).json() })
  }
  files.set("/main.json", new Blob([JSON.stringify(wanted)], { type: "application/json" }))
  return files
}

export async function openMain(engine: Engine): Promise<MainLab> {
  await mkdir(SCRATCH, { recursive: true })
  const profile = await mkdtemp(`${SCRATCH}/wm-`)
  const files = await (built ??= build())
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/") return new Response("<!doctype html><link rel=icon href=data:,><script type=module src=/page.js></script>", { headers: { ...ISOLATED, "content-type": "text/html" } })
      const body = files.get(pathname)
      return body ? new Response(body, { headers: ISOLATED }) : new Response("", { status: 404 })
    },
  })
  const playwright = await import(PLAYWRIGHT)
  const context = await playwright[engine].launchPersistentContext(profile, { headless: true, executablePath: ENGINES[engine], ...settingsOf(engine) })
  const page: Page = await context.newPage()
  page.on("pageerror", (error: Error) => console.error("main page error", error.message))
  page.on("console", (message: { text(): string }) => console.error("main console", message.text()))
  const reload = async (): Promise<void> => {
    await page.goto(server.url.href)
    await page.waitForFunction("globalThis.lab && globalThis.crossOriginIsolated")
  }
  await reload()
  return {
    version: context.browser()?.version() ?? "",
    call: (op, ...args) => page.evaluate(([name, rest]: [string, unknown[]]) => (globalThis as unknown as { lab(op: string, ...args: unknown[]): unknown }).lab(name, ...rest), [op, args] as [string, unknown[]]) as Promise<never>,
    run: (work) => page.evaluate(work),
    reload,
    async close() {
      await context.close()
      server.stop(true)
      await rm(profile, { recursive: true, force: true })
    },
  }
}
