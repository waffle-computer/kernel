/**
 * Memory of the whole browser at the prompt and while the scoreboard's cases run, as the scoreboard measures it: the
 * proportional share (PSS) of every process, less that of the same browser with an empty page.
 * Usage: bun memory.ts ENGINE OUT.jsonl TARGET,... CASE,...|none [ROUNDS]
 */
import { appendFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { ENGINES, type Engine, median, PLAYWRIGHT } from "../home/browsers.ts"
import { buildInputs } from "../home/scoreboard/board/lib/cases.ts"
import { buildExpected } from "../home/scoreboard/board/lib/expected.ts"
import { browserPss, PssPoller } from "../home/scoreboard/board/lib/memory.ts"
import { type PageMessage, startBoardServer } from "../home/scoreboard/board/lib/server.ts"
import { mappings } from "./mappings.ts"
import { collect, MAIN } from "./site.ts"

const TARGETS: Readonly<Record<string, string>> = {
  "start-opfs": "start/?fs=opfs",
  "start-memory": "start/?fs=memory",
  /** A quarter of the room for file contents. */
  "small-opfs": "start/?fs=opfs&pages=1024",
  "main-opfs": "waffle/?fs=opfs",
  "main-memory": "waffle/?fs=memory",
  "unkernel": "unkernel/?",
  "v86": "v86/?",
  /** Its runtime and its disk come from its own host. */
  "browserpod": "browserpod/?",
}
/** A target like `part-code` is one step of the start, without any case. */
const PART = "part-"
const LIMIT_MS = 240_000
const MIB = 2 ** 20
const [engine, out, targetList, caseList, rounds = "3"] = process.argv.slice(2) as [Engine, string, string, string, string?]
const targets = targetList.split(",")
const cases = caseList === "none" ? "" : caseList
const assets = await collect(["start"])
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin", "Cache-Control": "public, max-age=31536000, immutable" }
const typeOf = (path: string): string => (path.endsWith(".wasm") ? "application/wasm" : "text/javascript")
const PARTS_PAGE = `<!doctype html><html lang=en><meta charset=utf-8><link rel=icon href="data:,"><title>parts</title><script type=module src=/start/parts.js></script>`
const server = await startBoardServer({ checkout: MAIN, commit: "main" }, 0, async ({ pathname }) => {
  if (pathname === "/parts") return new Response(PARTS_PAGE, { headers: { ...ISOLATED, "Content-Type": "text/html" } })
  if (pathname === "/js/start.js") return new Response(`export * from "/start/board.js"`, { headers: { ...ISOLATED, "Content-Type": "text/javascript" } })
  const asset = assets.get(pathname)
  if (!asset) return undefined
  return new Response(typeof asset === "string" ? Bun.file(asset) : asset, { headers: { ...ISOLATED, "Content-Type": typeOf(pathname) } })
})
const expected: Record<string, string | undefined> = { ...buildExpected(buildInputs()) }

async function settled(): Promise<number> {
  const seen: number[] = []
  for (let i = 0; i < 5; i++) {
    await Bun.sleep(400)
    seen.push(browserPss().bytes / MIB)
  }
  return median(seen)
}
interface Report { readonly status: string; readonly results: readonly string[]; readonly reason?: string }
function faults(message: PageMessage): string[] {
  const { cases: done = {}, error } = message as unknown as { cases?: Record<string, Report>; error?: string }
  if (error) return [error]
  return Object.entries(done).flatMap(([id, { status, results, reason }]) => {
    if (status === "na") return []
    if (status !== "ok") return [`${id}: ${status} ${reason}`]
    return results.every((got) => expected[id] === undefined || got === expected[id]) ? [] : [`${id}: got ${results}`]
  })
}

/** What a system cannot run. Its peak is then not that of the same load. */
const missing = ({ cases: done = {} }: { cases?: Record<string, Report> }): string[] => Object.keys(done).filter((id) => done[id]!.status === "na")

const playwright = await import(PLAYWRIGHT)
let sequence = 0
let bad = 0
async function session(target: string, round: number): Promise<void> {
  const profile = await mkdtemp(`${process.env.LAB_SCRATCH ?? "/work/tmp"}/sm-`)
  const context = await playwright[engine].launchPersistentContext(profile, {
    headless: true, executablePath: ENGINES[engine], viewport: { width: 1280, height: 800 },
    // It keeps a process ready for the next page, for a while, which would count or not count by chance.
    ...(engine === "chromium" && { args: ["--disable-features=SpareRendererForSitePerProcess"] }),
    ...(engine === "firefox" && { firefoxUserPrefs: { "javascript.options.asyncstack": false } }),
  })
  const row: Record<string, unknown> = { at: new Date().toISOString(), engine, version: context.browser()?.version(), target, round, cases, load: loadavg()[0] }
  const log: string[] = []
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    page.on("pageerror", (error: Error) => log.push(error.message))
    page.on("console", (message: { type(): string; text(): string }) => message.type() === "error" && log.push(message.text()))
    await page.goto("about:blank")
    const blank = await settled()
    const run = `m${process.pid}-${++sequence}`
    const part = target.startsWith(PART) ? target.slice(PART.length) : undefined
    await page.goto(part ? `${server.url}/parts?part=${part}&run=${run}` : `${server.url}/t/${TARGETS[target]}&run=${run}&cases=${cases}&samples=1&hold=1`, { waitUntil: "commit" })
    const booted = await server.wait("booted", run, LIMIT_MS)
    if (booted.error) throw new Error(String(booted.error))
    row.ms = booted.ms
    row.promptMiB = (await settled()) - blank
    row.promptMaps = mappings()
    if (cases && !part) {
      const poller = new PssPoller(100)
      server.release(run)
      const message = await server.wait("result", run, LIMIT_MS)
      const { peakBytes, polls } = poller.stop()
      row.missing = missing(message as { cases?: Record<string, Report> })
      const wrong = faults(message)
      if (wrong.length > 0) throw new Error(wrong.join("\n"))
      Object.assign(row, { peakMiB: peakBytes / MIB - blank, polls, afterMiB: (await settled()) - blank, afterMaps: mappings() })
    }
    row.blankMiB = blank
  } catch (error) {
    bad++
    row.failed = `${String(error)} ${log.join(" | ").slice(0, 1500)}`
  }
  await Promise.race([context.close().catch(() => undefined), Bun.sleep(8000)])
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
  appendFileSync(out, `${JSON.stringify(row)}\n`)
  const shown = ["blankMiB", "promptMiB", "peakMiB", "afterMiB", "ms"].map((key) => `${key} ${(row[key] as number | undefined)?.toFixed(1)}`)
  console.log(engine, target, shown.join(" "), `load ${(row.load as number).toFixed(0)}`, (row.missing as string[] | undefined)?.join(" ") ?? "", row.failed ?? "")
}
for (let round = 0; round < Number(rounds); round++) {
  for (let i = 0; i < targets.length; i++) await session(targets[(i + round) % targets.length]!, round)
}
await server.stop()
process.exit(bad)
