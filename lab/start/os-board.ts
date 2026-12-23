/**
 * Waffle OS and BrowserPod from navigation to a prompt and to an echoed command, as the scoreboard's fast line measures
 * them: the page's own files come from this machine, its programs and all of BrowserPod from the internet. Every session is
 * a new browser with an empty profile: a first visit, two more from an empty page, and the reload button.
 * Usage: bun os-board.ts ENGINE OUT.jsonl TARGET,... [ROUNDS] [LINE]
 * A target is `browserpod` or a folder in LAB_OS_DISTS. `NAME@local` serves the programs from here too, `NAME?QUERY` adds a query.
 */
import { appendFileSync, closeSync, fsyncSync, openSync, writeSync } from "node:fs"
import { mkdtemp, open, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { gzipSync } from "node:zlib"
import { ENGINES, type Engine, PLAYWRIGHT } from "../home/browsers.ts"
import { LINES, Shaper } from "./shape.ts"
import { collect, serve } from "./site.ts"

const DISTS = process.env.LAB_OS_DISTS ?? "/work/cache/waffle-redesign/start/os"
const MIRRORS = process.env.LAB_PROGRAM_MIRRORS ?? "/work/reports/waffle-speed/harness-scoreboard/.cache/programs"
const RELEASES = /https:\/\/packages\.waffleos\.dev\/v1\/program-releases\/(programs-v[\d.]+)\//g
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" }
const BROWSERPOD = "browserpod"
const LOCAL = "@local"
/** As this file read the screen until 23 December, to see what that changed. */
const EARLY = "+early"
const VISITS = ["cold", "warm", "again", "reload"] as const
type Visit = (typeof VISITS)[number]
/** As the scoreboard: an empty page for this long between two visits. */
const PAUSE_MS = 500
const LIMIT_MS = 45_000
const SCRATCH = process.env.LAB_SCRATCH ?? "/work/tmp"
const wanted = (process.env.LAB_VISITS?.split(",") ?? VISITS) as Visit[]
/** Rest after a visit, so that what the page does after its prompt is over. 0 is the scoreboard's way. */
const REST_MS = Number(process.env.LAB_REST_MS ?? 0)

/** Chromium only: a folder that gets a trace with a CPU profile of every thread for each visit. The times are longer then. */
const TRACES = process.env.LAB_TRACES
const TRACED = ["blink.user_timing", "devtools.timeline", "toplevel", "v8", "v8.wasm", "v8.execute", "disabled-by-default-v8.cpu_profiler", "disabled-by-default-v8.compile", "loading", "gpu"]

const [engine, out, list, rounds = "3", lineName] = process.argv.slice(2) as [Engine, string, string, string?, string?]
const targets = list.split(",")
const line = lineName ? LINES[lineName] : undefined
const shaper = line && new Shaper(line)

interface OsSite { readonly url: string; reset(): void; sent(): Sent }
interface Sent { readonly requests: number; readonly bytes: number; readonly paths: readonly string[] }
interface OsFile { readonly type: string; readonly body: Uint8Array<ArrayBuffer>; readonly zip: Uint8Array<ArrayBuffer> }
const osFile = (type: string, body: Uint8Array<ArrayBuffer>, packed: boolean): OsFile => ({ type, body, zip: packed ? body : new Uint8Array(gzipSync(body, { level: 9 })) })

/** One built Waffle OS on a port of its own. Over a slow line its files are sent compressed. */
async function osSite(target: string): Promise<OsSite> {
  const [name] = target.replace(EARLY, "").split(/[@?]/)
  const local = target.includes(LOCAL)
  const files = new Map<string, OsFile>()
  const releases = new Set<string>()
  let log: string[] = []
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      const path = pathname === "/" ? "/index.html" : pathname
      const file = files.get(path)
      if (!file) return new Response("Not found", { status: 404, headers: HEADERS })
      log.push(path)
      const kept = path.startsWith("/assets/") || path.startsWith("/__programs/")
      const zipped = shaper !== undefined && file.zip !== file.body
      return new Response(zipped ? file.zip : file.body, { headers: { ...HEADERS, "Content-Type": file.type, "Cache-Control": kept ? "public, max-age=31536000, immutable" : "no-cache", ...(zipped && { "Content-Encoding": "gzip" }) } })
    },
  })
  const port = shaper ? await shaper.front(server.port!) : server.port!
  for (const path of new Bun.Glob("**/*").scanSync(`${DISTS}/${name}`)) {
    if (/\.(br|gz)$/.test(path)) continue
    const file = Bun.file(`${DISTS}/${name}/${path}`)
    let body: Uint8Array<ArrayBuffer> = new Uint8Array(await file.arrayBuffer())
    if (/\.(m?js|html)$/.test(path)) {
      const text = new TextDecoder().decode(body)
      for (const [, release] of text.matchAll(RELEASES)) releases.add(release!)
      if (local) body = new TextEncoder().encode(text.replaceAll(RELEASES, `http://127.0.0.1:${port}/__programs/$1/`))
    }
    files.set(`/${path}`, osFile(file.type, body, /\.woff2$/.test(path)))
  }
  for (const release of local ? releases : []) {
    for (const path of new Bun.Glob("*").scanSync(`${MIRRORS}/${release}`)) {
      const body = new Uint8Array(await Bun.file(`${MIRRORS}/${release}/${path}`).arrayBuffer())
      files.set(`/__programs/${release}/${path}`, osFile(path.endsWith(".wasm") ? "application/wasm" : "application/octet-stream", body, /\.t?gz$/.test(path)))
    }
  }
  return {
    url: `http://127.0.0.1:${port}/${target.includes("?") ? target.replace(EARLY, "").slice(target.indexOf("?")) : ""}`,
    reset: () => void (log = []),
    sent: () => ({ requests: log.length, bytes: log.reduce((sum, path) => sum + files.get(path)!.zip.length, 0), paths: log.slice() }),
  }
}

interface Times { readonly steps?: unknown; readonly promptMs: number; readonly echoMs: number; readonly marks: readonly (readonly [string, number])[]; readonly loads: readonly (readonly [string, number, number])[]; readonly paints: readonly (readonly [string, number])[] }
/** Runs in the page: wait for the prompt, type a command as a keyboard would, wait for its answer. */
const untilEcho = async ({ limitMs, early }: { limitMs: number; early: boolean }): Promise<Times> => {
  const end = performance.now() + limitMs
  let lines: (() => string[]) | undefined
  const until = async (match: (text: string) => boolean, what: string): Promise<number> => {
    let text = ""
    while (performance.now() < end) {
      const url = performance.getEntriesByType("resource").find(({ name }) => /\/assets\/desktop-.*\.js$/.test(name))?.name
      lines ??= (globalThis as { visibleLines?: () => string[] }).visibleLines
      // The desktop's module depends on the page's entry module. Importing it before the page did would start the page too early.
      const started = early || document.querySelector<HTMLElement>("#bootloader")?.hidden
      if (url && started) lines ??= ((await import(url)) as { visibleLines(): string[] }).visibleLines
      text = lines?.().map((line) => line.trimEnd()).join("\n").trimEnd() ?? ""
      if (match(text)) return performance.now()
      await new Promise((resolve) => setTimeout(resolve, 4))
    }
    throw new Error(`no ${what}; the page shows: ${text.slice(-300)} ${document.body.innerText.trim().slice(-300)}`)
  }
  const promptMs = await until((text) => /~ \$$/.test(text), "prompt")
  const area = document.querySelector("textarea")!
  area.focus()
  const paste = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => "echo SB''_READY" } })
  area.dispatchEvent(paste)
  for (const type of ["keydown", "keyup"]) {
    const event = new KeyboardEvent(type, { key: "Enter", code: "Enter", bubbles: true, cancelable: true })
    for (const name of ["keyCode", "which"]) Object.defineProperty(event, name, { value: 13 })
    area.dispatchEvent(event)
  }
  const echoMs = await until((text) => text.includes("SB_READY"), "echo")
  const entries = (type: string) => performance.getEntriesByType(type)
  return {
    promptMs, echoMs,
    steps: (globalThis as { steps?: () => unknown }).steps?.(),
    marks: entries("mark").map(({ name, startTime }) => [name, startTime] as const),
    loads: (entries("resource") as PerformanceResourceTiming[]).map(({ name, startTime, responseEnd }) => [name.slice(name.lastIndexOf("/") + 1), startTime, responseEnd] as const),
    paints: entries("paint").map(({ name, startTime }) => [name, startTime] as const),
  }
}

/** How long the drive with the profiles takes to save 4 KiB. */
function syncMs(): number {
  const path = `${SCRATCH}/so-sync-${process.pid}`
  const file = openSync(path, "w")
  const started = performance.now()
  writeSync(file, new Uint8Array(4096))
  fsyncSync(file)
  const took = performance.now() - started
  closeSync(file)
  void rm(path, { force: true })
  return took
}

/** While the drive with the profiles stands still, whatever opens a file waits. So it is asked twice a second, beside every visit. */
const DRIVE_MS = 500
class Drive {
  private worst = 0
  private asked = 0
  private readonly file = open(`${SCRATCH}/so-drive-${process.pid}`, "w")
  private readonly timer = setInterval(() => void this.ask(), DRIVE_MS)
  private async ask(): Promise<void> {
    if (this.asked) return
    this.asked = performance.now()
    const file = await this.file
    await file.write(new Uint8Array(4096), 0, 4096, 0)
    await file.sync()
    this.worst = Math.max(this.worst, performance.now() - this.asked)
    this.asked = 0
  }
  /** The slowest answer since the last call, also one that has not come yet. */
  worstMs(): number {
    const ms = Math.max(this.worst, this.asked ? performance.now() - this.asked : 0)
    this.worst = 0
    return ms
  }
  async stop(): Promise<void> {
    clearInterval(this.timer)
    await (await this.file).close()
    await rm(`${SCRATCH}/so-drive-${process.pid}`, { force: true })
  }
}
const drive = new Drive()

const sites = new Map<string, OsSite>()
for (const target of targets) if (target !== BROWSERPOD) sites.set(target, await osSite(target))
const pod = targets.includes(BROWSERPOD) ? await serve(await collect([BROWSERPOD]), false) : undefined
const proxy = shaper && pod ? { server: `http://127.0.0.1:${await shaper.proxy()}`, bypass: "127.0.0.1" } : undefined
const playwright = await import(PLAYWRIGHT)
type Page = { goto(url: string, options: object): Promise<unknown>; reload(options: object): Promise<unknown>; evaluate<T, A>(work: (arg: A) => T, arg: A): Promise<Awaited<T>>; on(name: string, work: (arg: never) => void): void }
const COMMIT = { waitUntil: "commit" }

interface Session { send(method: string, options?: object): Promise<{ stream?: string; data?: string; eof?: boolean; base64Encoded?: boolean }>; once(name: string, work: (event: { stream: string }) => void): void }
async function trace(context: { newCDPSession(page: Page): Promise<Session> }, page: Page, path: string): Promise<() => Promise<void>> {
  const session = await context.newCDPSession(page)
  await session.send("Tracing.start", { transferMode: "ReturnAsStream", traceConfig: { recordMode: "recordAsMuchAsPossible", includedCategories: TRACED } })
  return async () => {
    const done = new Promise<{ stream: string }>((resolve) => session.once("Tracing.tracingComplete", resolve))
    await session.send("Tracing.end")
    const { stream } = await done
    const parts: string[] = []
    for (;;) {
      const { data = "", eof, base64Encoded } = await session.send("IO.read", { handle: stream, size: 1 << 20 })
      parts.push(base64Encoded ? Buffer.from(data, "base64").toString() : data)
      if (eof) break
    }
    await Bun.write(path, parts.join(""))
  }
}

let sequence = 0
let bad = 0
async function session(target: string, round: number): Promise<void> {
  const profile = await mkdtemp(`${SCRATCH}/so-`)
  const row: Record<string, unknown> = { at: new Date().toISOString(), engine, target, round, line: line?.name, load: loadavg()[0], syncMs: syncMs() }
  const said: string[] = []
  let far: string[] = []
  const context = await playwright[engine].launchPersistentContext(profile, {
    headless: true, executablePath: ENGINES[engine], viewport: { width: 1280, height: 800 },
    ...(engine === "chromium" && { args: ["--enable-gpu", "--ignore-gpu-blocklist"] }),
    ...(engine === "firefox" && { firefoxUserPrefs: { "javascript.options.asyncstack": false } }),
    ...(target === BROWSERPOD && proxy && { proxy }),
  })
  row.version = context.browser()?.version()
  const page: Page = context.pages()[0] ?? (await context.newPage())
  page.on("pageerror", (error: Error) => said.push(error.message))
  page.on("console", (message: { type(): string; text(): string }) => message.type() === "error" && said.push(message.text()))
  context.on("request", (request: { url(): string }) => request.url().startsWith("https:") && far.push(request.url()))
  const site = sites.get(target)
  let run = ""
  const visitPage = async (visit: Visit): Promise<void> => {
    if (visit === "reload") return void (await page.reload(COMMIT))
    await page.goto("about:blank", COMMIT)
    await Bun.sleep(PAUSE_MS)
    await shaper?.quiet()
    run = `${process.pid}-${++sequence}`
    await page.goto(site?.url ?? `http://127.0.0.1:${pod!.port}/t/browserpod/?run=${run}`, COMMIT)
  }
  try {
    for (const visit of wanted) {
      site?.reset()
      far = []
      const stop = TRACES && site ? await trace(context, page, `${TRACES}/${target}-${visit}-${round}.json`) : undefined
      drive.worstMs()
      await visitPage(visit)
      const times = site ? await page.evaluate(untilEcho, { limitMs: LIMIT_MS, early: target.endsWith(EARLY) }) : await pod!.wait("result", run, LIMIT_MS)
      await stop?.()
      if ("error" in times && times.error) throw new Error(`${visit}: ${times.error}`)
      // Before its first byte no page can do anything.
      const asked = await page.evaluate(() => performance.getEntriesByType("navigation").map((entry) => [(entry as PerformanceNavigationTiming).requestStart, (entry as PerformanceNavigationTiming).responseStart])[0], undefined)
      row[visit] = { ...times, asked, driveMs: drive.worstMs(), sent: site?.sent(), far }
      await Bun.sleep(REST_MS)
    }
  } catch (error) {
    bad++
    row.failed = `${String(error).slice(0, 1200)} | ${said.join(" | ").slice(0, 1200)}`
  }
  await Promise.race([context.close().catch(() => undefined), Bun.sleep(8000)])
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
  appendFileSync(out, `${JSON.stringify(row)}\n`)
  const shown = wanted.map((visit) => {
    const { promptMs, echoMs, sent } = (row[visit] ?? {}) as Partial<Times> & { sent?: Sent }
    return `${visit} ${promptMs?.toFixed(0) ?? "-"}/${echoMs?.toFixed(0)}${sent ? ` ${sent.requests}r ${(sent.bytes / 1024).toFixed(0)}K` : ""}`
  })
  console.log(engine, target, shown.join(" | "), `load ${(row.load as number).toFixed(0)} sync ${(row.syncMs as number).toFixed(1)}`, row.failed ?? "")
}
for (let round = 0; round < Number(rounds); round++) {
  for (let i = 0; i < targets.length; i++) await session(targets[(i + round) % targets.length]!, round)
}
pod?.stop()
shaper?.stop()
await drive.stop()
process.exit(bad)
