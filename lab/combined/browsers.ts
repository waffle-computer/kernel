/** Build the joined prototype, serve it with cross-origin isolation, and open it in one engine. */
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import type { BrowserContext, Page } from "playwright"
import { ENGINES, type Engine, type LaunchOptions, PLAYWRIGHT, WHOLE_CHROMIUM } from "../home/browsers.ts"

const HERE = import.meta.dir
const PROGRAMS = process.env.LAB_PROGRAMS ?? "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43"
const WAFFLIFY = process.env.LAB_WAFFLIFY ?? `${HERE}/../../packages/waffle/interrupt/wafflify.wasm`
/** Built by `guests/build.ts`. */
const GUESTS = process.env.LAB_GUESTS ?? "/work/tmp/wcomb"
const SCRATCH = process.env.LAB_SCRATCH ?? "/work/tmp"
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }

export interface Lab {
  readonly engine: Engine
  readonly version: string
  call<T>(op: string, ...args: unknown[]): Promise<T>
  /** Run a function of the script in the page. */
  run<T>(work: () => T): Promise<T>
  /** A fresh page. */
  reload(): Promise<void>
  close(): Promise<void>
  /** Kill every process of this browser at once, and start it again on the same profile. */
  crash(): Promise<number>
}

/** A job that waits in a queue runs a build made beforehand, whose directory `LAB_DIST` names. */
const FROZEN = process.env.LAB_DIST
export async function buildInto(out: string): Promise<void> {
  const built = await Bun.build({ entrypoints: ["page.ts", "worker.ts", "disk-worker.ts"].map((name) => `${HERE}/${name}`), outdir: out, target: "browser", format: "esm" })
  if (!built.success) throw new Error(built.logs.join("\n"))
  await Bun.write(`${out}/wafflify.wasm`, Bun.file(WAFFLIFY))
  for (const name of ["guest.wasm", "files.wasm", "execs.wasm"]) await Bun.write(`${out}/${name}`, Bun.file(`${GUESTS}/${name}`))
}

export async function openLab(engine: Engine, whole = false): Promise<Lab> {
  await mkdir(SCRATCH, { recursive: true })
  const scratch = await mkdtemp(`${SCRATCH}/wc-`)
  const dist = FROZEN ?? `${scratch}/dist`
  if (!FROZEN) await buildInto(dist)
  const files = new Set(["page.js", "worker.js", "disk-worker.js", "wafflify.wasm", "guest.wasm", "files.wasm", "execs.wasm"])
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/") return new Response("<!doctype html><link rel=icon href=data:,><script type=module src=/page.js></script>", { headers: { ...ISOLATED, "content-type": "text/html" } })
      const program = /^\/programs\/([\w.-]+)$/.exec(pathname)?.[1]
      const name = pathname.slice(1)
      if (!program && !files.has(name)) return new Response("", { status: 404 })
      return new Response(Bun.file(program ? `${PROGRAMS}/${program}` : `${dist}/${name}`), { headers: ISOLATED })
    },
  })
  const profile = `${scratch}/profile`
  const playwright = await import(PLAYWRIGHT)
  const options: LaunchOptions = whole && engine === "chromium" ? WHOLE_CHROMIUM : {}
  // OPFS needs a profile on disk in WebKit.
  const launch = (): Promise<BrowserContext> => playwright[engine].launchPersistentContext(profile, { headless: true, executablePath: ENGINES[engine], ...options })
  const open = async (): Promise<Page> => {
    const opened = await context.newPage()
    opened.on("pageerror", (error: Error) => console.error(engine, "page error", error.message))
    opened.on("console", (message: { text(): string }) => console.error(engine, "console", message.text()))
    return opened
  }
  let context = await launch()
  let page = await open()
  const reload = async (): Promise<void> => {
    await page.goto(server.url.href)
    await page.waitForFunction("globalThis.lab && globalThis.crossOriginIsolated")
  }
  await reload()
  return {
    engine,
    version: context.browser()?.version() ?? (await page.evaluate("navigator.userAgent")),
    call: (op, ...args) => page.evaluate(([name, rest]: [string, unknown[]]) => (globalThis as unknown as { lab(op: string, ...args: unknown[]): unknown }).lab(name, ...rest), [op, args] as [string, unknown[]]) as Promise<never>,
    run: (work) => page.evaluate(work),
    reload,
    async close() {
      await context.close()
      server.stop(true)
      await rm(scratch, { recursive: true, force: true })
    },
    async crash() {
      const killed = await killProfile(profile)
      await Promise.race([context.close().catch(() => undefined), Bun.sleep(5000)])
      context = await launch()
      page = await open()
      await reload()
      return killed
    },
  }
}

/** Kill this run's browser and only that: the processes started with its own profile directory, and their children. */
async function killProfile(profile: string): Promise<number> {
  const parents = new Map<number, number>()
  const mine = new Set<number>()
  for (const name of await readdir("/proc")) {
    const pid = Number(name)
    if (!Number.isInteger(pid) || pid === process.pid) continue
    const [line, stat] = await Promise.all([readFile(`/proc/${pid}/cmdline`, "utf8"), readFile(`/proc/${pid}/stat`, "utf8")]).catch(() => ["", ""] as const)
    if (!stat) continue
    parents.set(pid, Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]))
    if (line.includes(profile)) mine.add(pid)
  }
  for (let grew = true; grew; ) {
    const children = Array.from(parents).filter(([pid, parent]) => mine.has(parent) && !mine.has(pid))
    for (const [pid] of children) mine.add(pid)
    grew = children.length > 0
  }
  if (mine.size === 0) throw new Error("found no browser process to kill")
  for (const pid of mine) end(pid)
  return mine.size
}
function end(pid: number): void {
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // It was gone already.
  }
}
export type { Engine }
