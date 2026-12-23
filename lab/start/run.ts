/**
 * From navigation to an echoed command and to the first command that is a program: a first visit, a reload, and a second
 * reload, by when the engines have kept what they compiled. All systems take turns, each visit has its own browser.
 * Usage: bun run.ts ENGINE OUT.jsonl TARGET,... [ROUNDS] [LINE]
 */
import { appendFileSync } from "node:fs"
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { ENGINES, type Engine, PLAYWRIGHT } from "../home/browsers.ts"
import { LINES, Shaper } from "./shape.ts"
import { collect, type Message, serve, type SystemName } from "./site.ts"

/** The page and its query. */
export const TARGETS: Readonly<Record<string, string>> = {
  "main-opfs": "main/?fs=opfs",
  "main-memory": "main/?fs=memory",
  "unkernel": "unkernel/?",
  "browserpod": "browserpod/?",
  "combined-opfs": "combined/?fs=opfs",
  "combined-memory": "combined/?fs=memory",
  /** One thing after the other, but with prepared programs that are fetched when wanted. */
  "turn-opfs": "start/?fs=opfs&turn=1",
  "start-opfs": "start/?fs=opfs",
  /** Leaves its disk Worker asleep when the page is left. */
  "stay-opfs": "start/?fs=opfs&stay=1",
  "start-memory": "start/?fs=memory",
  "ahead-opfs": "start/?fs=opfs&ahead=1",
  "fork-opfs": "start/?fs=opfs&ahead=1&warm=fork",
  "clear-opfs": "start/?fs=opfs&ahead=1&warm=clear",
  "run-opfs": "start/?fs=opfs&ahead=1&warm=run",
}
/** The last one is the reload button: the old page is still there when it starts. The others come from an empty page. */
const VISITS = ["cold", "warm", "again", "reload"] as const
type Visit = (typeof VISITS)[number]
const LIMIT_MS = 60_000
const PAUSE_MS = 700

const [engine, out, list, rounds = "3", lineName] = process.argv.slice(2) as [Engine, string, string, string?, string?]
const targets = list.split(",")
const systems = Array.from(new Set(targets.map((target) => TARGETS[target]!.split("/")[0] as SystemName)))
const line = lineName ? LINES[lineName] : undefined
const site = await serve(await collect(systems), line !== undefined)
const shaper = line && new Shaper(line)
const port = shaper ? await shaper.front(site.port) : site.port
const proxy = shaper && targets.includes("browserpod") ? { server: `http://127.0.0.1:${await shaper.proxy()}` } : undefined
const SCRATCH = process.env.LAB_SCRATCH ?? "/work/tmp"
const playwright = await import(PLAYWRIGHT)

/** How long the drive with the profiles takes to save 4 KiB. A slow one looks like a slow kernel. */
function syncMs(): number {
  const path = `${SCRATCH}/st-sync-${process.pid}`
  const file = openSync(path, "w")
  const started = performance.now()
  writeSync(file, new Uint8Array(4096))
  fsyncSync(file)
  const took = performance.now() - started
  closeSync(file)
  void rm(path, { force: true })
  return took
}

let sequence = 0
let bad = 0
async function session(target: string, round: number): Promise<void> {
  const profile = await mkdtemp(`${SCRATCH}/st-`)
  const row: Record<string, unknown> = { at: new Date().toISOString(), engine, target, round, line: line?.name, load: loadavg()[0], syncMs: syncMs() }
  const log: string[] = []
  /** Open the page for this visit. Answers the name of its report. */
  let run = ""
  const open = async (visit: Visit, page: { goto(url: string, options: object): Promise<unknown>; reload(options: object): Promise<unknown> }): Promise<string> => {
    const options = { waitUntil: "commit" }
    if (visit === "reload") {
      await page.reload(options)
      return run
    }
    await page.goto("about:blank", options)
    await Bun.sleep(PAUSE_MS)
    await shaper?.quiet()
    run = `${process.pid}-${++sequence}`
    site.sent()
    await page.goto(`http://127.0.0.1:${port}/t/${TARGETS[target]}&run=${run}`, options)
    return run
  }
  const context = await playwright[engine].launchPersistentContext(profile, {
    headless: true, executablePath: ENGINES[engine], viewport: { width: 1280, height: 800 },
    ...(engine === "firefox" && { firefoxUserPrefs: { "javascript.options.asyncstack": false } }),
    ...(target === "browserpod" && proxy && { proxy: { ...proxy, bypass: "127.0.0.1" } }),
  })
  try {
    row.version = context.browser()?.version()
    const page = context.pages()[0] ?? (await context.newPage())
    page.on("pageerror", (error: Error) => log.push(error.message))
    page.on("console", (message: { type(): string; text(): string }) => message.type() === "error" && log.push(message.text()))
    for (const visit of VISITS) {
      const message: Message = await site.wait("result", await open(visit, page), LIMIT_MS)
      if (message.error) throw new Error(`${visit}: ${message.error}`)
      const { bytes, files } = site.sent()
      row[visit] = { ...message, sent: bytes, files }
    }
  } catch (error) {
    bad++
    row.failed = `${String(error)} ${log.join(" | ").slice(0, 1500)}`
  }
  await Promise.race([context.close().catch(() => undefined), Bun.sleep(8000)])
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
  appendFileSync(out, `${JSON.stringify(row)}\n`)
  const shown = VISITS.map((visit) => {
    const { echoMs, externalMs, secondTookMs, sent, restedMs } = (row[visit] ?? {}) as Record<string, number> & { restedMs?: number[] }
    return `${visit} ${echoMs?.toFixed(0)}/${externalMs?.toFixed(0)} then ${secondTookMs?.toFixed(1)} rested ${restedMs?.toSorted((a, b) => a - b)[2]?.toFixed(1)} ${((sent ?? 0) / 1024).toFixed(0)}K`
  })
  console.log(engine, target, shown.join(" | "), `load ${(row.load as number).toFixed(0)} sync ${(row.syncMs as number).toFixed(1)}`, row.failed ?? "")
}
for (let round = 0; round < Number(rounds); round++) {
  // Everybody is first once, second once, and so on.
  for (let i = 0; i < targets.length; i++) await session(targets[(i + round) % targets.length]!, round)
}
site.stop()
shaper?.stop()
process.exit(bad)
