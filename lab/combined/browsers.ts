/** Build the joined prototype, serve it with cross-origin isolation, and open it in one engine. */
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { resolve } from "node:path"
import type { BunPlugin } from "bun"
import type { BrowserContext, CDPSession, Page } from "playwright"
import { CHECKED, noteMisuse } from "../files/checked.ts"
import { ENGINES, type Engine, type LaunchOptions, PLAYWRIGHT, settingsOf, WHOLE_CHROMIUM } from "../home/browsers.ts"
import { GUEST_NAMES } from "./guest-names.ts"
import { ADDED_GUESTS, BUN_SOURCE, GUESTS, PROGRAMS, SCRATCH, WAFFLIFY } from "./places.ts"
import { CORE_FILES, copyCore } from "../../packages/waffle/tests/kernel/built-core.ts"

const HERE = import.meta.dir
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
  /** Chromium's own tools for the page. */
  tools(): Promise<CDPSession>
  /** What this browser's processes have in memory, shared pages divided among those that share them, in MiB. */
  memory(): Promise<number>
  /** Collect garbage now. */
  collect(): Promise<void>
}

export interface OpenOptions {
  /** The whole Chromium, which turns a bad memory access into a trap. */
  readonly whole?: boolean
  /** A build made beforehand, also of another version, and the programs for it. */
  readonly dist?: string | undefined
  readonly programs?: string
  /** More for the command line of the engine. */
  readonly args?: readonly string[]
  /** Test programs beside the usual ones. */
  readonly guests?: readonly string[]
  /** The folder of the page and the Workers, for a part of the prototype that adds to them. */
  readonly entries?: string
  /** Other files to serve, by the name that the page asks for. */
  readonly files?: Readonly<Record<string, string>>
  /** Answers for some paths instead of the files, for tests of what comes late, wrong or not at all. */
  readonly respond?: (path: string) => Response | Promise<Response> | undefined
}
/** A part of the prototype may bring its own of these. */
const ENTRIES = { page: "page.ts", worker: "worker.ts", "disk-worker": "disk-worker.ts" }
const SHARED_ENTRIES = { "admission-worker": "admission-worker.ts", "contract-worker": "core/contract-worker.ts", "lane-worker": "../threads/lane/worker.ts", runner: "../threads/lane/runner.ts" }
/** What a part of the prototype has instead of a shared one. */
async function ownOf(entries: string, name: string): Promise<string | undefined> {
  const path = `${entries}/${name}.ts`
  return (await Bun.file(path).exists()) ? path : undefined
}
/** `define` is `CHECKED` for a test, and nothing for a timing. */
export async function buildInto(out: string, guests: readonly string[] = GUEST_NAMES.concat(ADDED_GUESTS), entries = HERE, define: Record<string, string> = {}): Promise<void> {
  for (const [name, path] of Object.entries(ENTRIES)) await buildOne(`${entries}/${path}`, out, name, define)
  for (const [name, path] of Object.entries(SHARED_ENTRIES)) await buildOne(await ownOf(entries, name) ?? `${HERE}/${path}`, out, name, define)
  if (guests.includes(BUN)) await buildOne(`${HERE}/../threads/lane/bun/adapter.ts`, out, BUN_ADAPTER, define)
  await Bun.write(`${out}/wafflify.wasm`, Bun.file(WAFFLIFY))
  await copyCore(`${out}/core`)
  for (const name of guests) await Bun.write(`${out}/${name}.wasm`, Bun.file(`${GUESTS}/${name}.wasm`))
}
/** What a page takes that does not choose. */
const CHOSEN_CORE = `<script>globalThis.labCore = ${JSON.stringify(process.env.LAB_CORE ?? "")}</script>`
/** Bun brings along a part of itself that runs in its Worker. */
const BUN = "bun"
const BUN_ADAPTER = "bun-adapter"
const bunSource: BunPlugin = {
  name: "bun-wasm",
  setup(build) {
    build.onResolve({ filter: /^bun-wasm\/engine-host$/ }, () => ({ path: `${BUN_SOURCE}/engine-host.js` }))
    build.onResolve({ filter: /^waffle\/adapter\/worker$/ }, () => ({ path: resolve(HERE, "../../packages/waffle/core/memory-views.ts") }))
  },
}
async function buildOne(path: string, out: string, name: string, define: Record<string, string>): Promise<void> {
  const built = await Bun.build({ entrypoints: [path], define, plugins: [bunSource], outdir: out, naming: `${name}.[ext]`, target: "browser", format: "esm" })
  if (!built.success) throw new Error(built.logs.join("\n"))
}

export async function openLab(engine: Engine, { whole = false, dist: made = process.env.LAB_DIST, programs = PROGRAMS, args = [], guests: added = [], entries = HERE, files: others = {}, respond }: OpenOptions = {}): Promise<Lab> {
  await mkdir(SCRATCH, { recursive: true })
  const scratch = await mkdtemp(`${SCRATCH}/wc-`)
  const dist = made ?? `${scratch}/dist`
  const guests = GUEST_NAMES.concat(ADDED_GUESTS, added)
  if (!made) await buildInto(dist, guests, entries, CHECKED)
  const files = new Set(Object.keys(ENTRIES).concat(Object.keys(SHARED_ENTRIES)).map((name) => `${name}.js`).concat("wafflify.wasm", `${BUN_ADAPTER}.js`, CORE_FILES.map((path) => `core/${path}`), guests.map((name) => `${name}.wasm`)))
  const server = Bun.serve({
    port: 0,
    // An answer may be held back for longer than Bun's ten seconds.
    idleTimeout: 120,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const instead = await respond?.(pathname)
      if (instead) return new Response(instead.body, { status: instead.status, headers: { ...ISOLATED, "content-type": "application/wasm" } })
      if (pathname === "/") return new Response("<!doctype html><link rel=icon href=data:,>" + CHOSEN_CORE + "<script type=module src=/page.js></script>", { headers: { ...ISOLATED, "content-type": "text/html" } })
      if (pathname === "/clear") return new Response("", { headers: { ...ISOLATED, "Clear-Site-Data": '"storage"' } })
      const program = /^\/programs\/([\w.-]+)$/.exec(pathname)?.[1]
      const name = pathname.slice(1)
      if (others[name]) return new Response(Bun.file(others[name]), { headers: ISOLATED })
      if (!program && !files.has(name)) return new Response("", { status: 404 })
      return new Response(Bun.file(program ? `${programs}/${program}` : `${dist}/${name}`), { headers: ISOLATED })
    },
  })
  const profile = `${scratch}/profile`
  const playwright = await import(PLAYWRIGHT)
  const options: LaunchOptions = whole && engine === "chromium" ? WHOLE_CHROMIUM : {}
  const command = args.length > 0 ? { args: (options.args ?? []).concat(args) } : {}
  // OPFS needs a profile on disk in WebKit.
  const launch = (): Promise<BrowserContext> => playwright[engine].launchPersistentContext(profile, { headless: true, executablePath: ENGINES[engine], ...settingsOf(engine), ...options, ...command })
  const open = async (): Promise<Page> => {
    const opened = await context.newPage()
    opened.on("pageerror", (error: Error) => {
      noteMisuse(error.message)
      console.error(engine, "page error", error.message)
    })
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
    tools: () => context.newCDPSession(page),
    collect: () => page.requestGC(),
    memory: async () => (await Promise.all(Array.from(await processesOf(profile), shareOf))).reduce((sum, kib) => sum + kib, 0) / 1024,
  }
}

async function shareOf(pid: number): Promise<number> {
  const rollup = await readFile(`/proc/${pid}/smaps_rollup`, "utf8").catch(() => "")
  return Number(/^Pss:\s+(\d+) kB/m.exec(rollup)?.[1] ?? 0)
}
/** The processes started with this run's own profile directory, and their children. */
async function processesOf(profile: string): Promise<ReadonlySet<number>> {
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
  return mine
}
/** Kill this run's browser and only that. */
async function killProfile(profile: string): Promise<number> {
  const mine = await processesOf(profile)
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
