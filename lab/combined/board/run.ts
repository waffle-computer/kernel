/**
 * The scoreboard's cases on the joined prototype and on main, one engine, in one go.
 * Usage: bun run.ts ENGINE OUT.jsonl TARGET,... CASE,... [SAMPLES] [ROUNDS]
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { resolve } from "node:path"
import type { PlaywrightEngine } from "../../home/scoreboard/board/lib/browser.ts"
import { buildInputs, CaseId } from "../../home/scoreboard/board/lib/cases.ts"
import { buildExpected } from "../../home/scoreboard/board/lib/expected.ts"
import { type PageMessage, startBoardServer } from "../../home/scoreboard/board/lib/server.ts"
import { Session } from "../../home/scoreboard/board/lib/session.ts"
import { PROGRAMS } from "../places.ts"
import { EXTENDED_SCRIPT, extraResults } from "./cases.ts"

/** The page and its query for each system. */
const TARGETS: Readonly<Record<string, string>> = {
  /** The one setting for everything. */
  "usual-memory": "combined/?fs=memory",
  "usual-opfs": "combined/?fs=opfs",
  /** Fixed numbers of Workers, to see what the one setting loses. */
  "combined-memory": "combined/?fs=memory&workers=1&spread=none",
  "combined-opfs": "combined/?fs=opfs&workers=1&spread=none",
  "combined-memory-busy2": "combined/?fs=memory&workers=2&spread=busy",
  "combined-memory-busy4": "combined/?fs=memory&workers=4&spread=busy",
  "combined-memory-busy8": "combined/?fs=memory&workers=8&spread=busy",
  "combined-memory-stages4": "combined/?fs=memory&workers=4&spread=stages",
  "combined-opfs-busy4": "combined/?fs=opfs&workers=4&spread=busy",
  "main-memory": "waffle/?fs=memory",
  "main-opfs": "waffle/?fs=opfs",
  "unkernel": "unkernel/?",
  "v86": "v86/?",
}
const PAGE_LIMIT_MS = 240_000
const HERE = import.meta.dir
const ROOT = resolve(HERE, "../../..")
const [engine, out, targetList, caseList, samples = "5", rounds = "2"] = process.argv.slice(2) as [PlaywrightEngine, string, string, string, string?, string?]
const MAIN = process.env.MAIN_CHECKOUT ?? "/work/worktrees/waffle/t3-d76d0438-12d3d929bb5029a1"
const MAIN_COMMIT = process.env.MAIN_COMMIT ?? "5bf8fabbf"
const targets = targetList.split(",")
const missing = targets.filter((target) => !TARGETS[target])
if (missing.length > 0) throw new Error(`unknown targets ${missing}`)

/** What the code asks of `process.env`, which a page does not have. */
const DEFINED = { "process.env.LAB_FIVE": JSON.stringify(process.env.LAB_FIVE ?? "") }
async function bundle(entry: string): Promise<Blob> {
  const built = await Bun.build({ entrypoints: [resolve(HERE, entry)], define: DEFINED, target: "browser", format: "esm", minify: true })
  if (!built.success) throw new AggregateError(built.logs, `bundle ${entry}`)
  return built.outputs[0]!
}
const served = new Map<string, Blob>([
  ["/js/local.js", await bundle("page.ts")],
  ["/js/combined.js", await bundle("adapter.ts")],
  ["/worker.js", await bundle("../worker.ts")],
  ["/disk-worker.js", await bundle("../disk-worker.ts")],
  ["/admission-worker.js", await bundle("../admission-worker.ts")],
  ["/wafflify.wasm", Bun.file(`${ROOT}/packages/waffle/interrupt/wafflify.wasm`)],
  ["/inputs/b.sh", new Blob([EXTENDED_SCRIPT])],
])
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin", "Cache-Control": "no-cache" }
const typeOf = (path: string): string => (path.endsWith(".wasm") ? "application/wasm" : "text/javascript")
/** The prototype's own programs. Main has its released ones under another path. */
const programOf = (path: string): Blob | undefined => (path.startsWith("/programs/") ? Bun.file(`${PROGRAMS}/${path.slice("/programs/".length)}`) : undefined)
const server = await startBoardServer({ checkout: MAIN, commit: MAIN_COMMIT }, 0, async ({ pathname }) => {
  const body = served.get(pathname) ?? programOf(pathname)
  return body && new Response(body, { headers: { ...ISOLATED, "Content-Type": typeOf(pathname) } })
})
const expected: Record<string, string | undefined> = { ...buildExpected(buildInputs()) }
Object.assign(expected, extraResults(expected[CaseId.COPY]!))

interface Report { readonly status: string; readonly samplesMs: readonly number[]; readonly results: readonly string[]; readonly reason?: string }
/** What is wrong with a page's results, in words. */
function faults(message: PageMessage): string[] {
  const { cases = {}, meta, error } = message as unknown as { cases?: Record<string, Report>; meta?: { check?: string }; error?: string }
  if (error) return [error]
  const wrong = Object.entries(cases).flatMap(([id, { status, results, reason }]) => {
    if (status !== "ok") return [`${id}: ${status} ${reason}`]
    const other = results.find((got) => expected[id] !== undefined && got !== expected[id])
    return other === undefined ? [] : [`${id}: got ${other}, expected ${expected[id]}`]
  })
  return meta?.check === expected.check ? wrong : wrong.concat(`inputs differ: ${meta?.check}`)
}

let sequence = 0
let failed = 0
async function measure(target: string, round: number): Promise<void> {
  const session = await Session.open(engine)
  const run = `c${process.pid}-${++sequence}`
  const load = loadavg()[0]
  const started = performance.now()
  let message: PageMessage | undefined
  let wrong: string[]
  try {
    await session.goto(`${server.url}/t/${TARGETS[target]}&run=${run}&cases=${caseList}&samples=${samples}`)
    message = await Promise.race([server.wait("result", run, PAGE_LIMIT_MS), session.crashed])
    wrong = faults(message)
  } catch (error) {
    wrong = [String(error), session.log.join("\n").slice(-1500)]
  }
  await session.close()
  failed += wrong.length
  appendFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), engine, version: session.version, target, round, main: MAIN_COMMIT, load, loadAfter: loadavg()[0], wrong, message })}\n`)
  const seen = (message as unknown as { cases?: Record<string, Report>; bootMs?: number } | undefined) ?? {}
  const times = Object.entries(seen.cases ?? {}).map(([id, { samplesMs }]) => `${id} ${samplesMs.toSorted((a, b) => a - b)[samplesMs.length >> 1]?.toFixed(1)}`)
  console.log(engine, target, `boot ${seen.bootMs?.toFixed(0)}`, times.join(", "), `(${((performance.now() - started) / 1000).toFixed(0)} s, load ${load?.toFixed(0)})`, wrong.length > 0 ? `WRONG ${wrong.join(" | ").slice(0, 1200)}` : "")
}

try {
  for (let round = 0; round < Number(rounds); round++) {
    for (const target of targets) await measure(target, round)
  }
} finally {
  await server.stop()
}
process.exit(failed ? 1 : 0)
