/**
 * The first command that somebody types in a page. Every page is a new browser, so nothing is left of the one before.
 * Usage: bun first.ts OUT.jsonl PAGES ENGINE [WAY...]
 */
import { appendFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { buildInto, type Engine, openLab } from "./browsers.ts"
import type { Ahead, FirstLine } from "./first-line.ts"
import { SCRATCH } from "./places.ts"

const [out, pages, engine, ...wanted] = process.argv.slice(2) as [string, string, Engine, ...string[]]
const LINES = 3
/** Longer than the last work of the start, shorter than anybody types. */
const REST_MS = 300
const SETTLE_MS = 700
const FEW = ["clear", "ls", "cat"]
const MORE = FEW.concat("cp", "rm", "mkdir", "grep", "head", "wc", "sort", "find", "which", "env", "echo", "seq")
const PLAIN: Ahead = { compile: [], instance: [], restMs: REST_MS, lines: LINES }
const WAYS: Readonly<Record<string, Ahead>> = {
  plain: PLAIN,
  /** Only the one that is typed, to see how much there is to gain. */
  compiled: { ...PLAIN, compile: ["clear"] },
  made: { ...PLAIN, instance: ["clear"] },
  few: { ...PLAIN, compile: FEW },
  more: { ...PLAIN, compile: MORE },
}
const ways = Object.entries(WAYS).filter(([way]) => wanted.length === 0 || wanted.includes(way))
const middle = (list: readonly number[], share = 0.5): string => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))]!.toFixed(2)
interface Row extends FirstLine { readonly way: string; readonly mib: number }

const dist = await mkdtemp(`${SCRATCH}/wc-first-`)
await buildInto(dist)
const rows: Row[] = []
let bad = 0
for (let page = 0; page < Number(pages); page++) {
  for (const [way, ahead] of page % 2 ? ways : ways.toReversed()) {
    const lab = await openLab(engine, { dist })
    try {
      await lab.call("boot")
      const first = await lab.call<FirstLine>("firstLine", "clear", ahead)
      await Bun.sleep(SETTLE_MS)
      const row = { ...first, way, mib: await lab.memory() }
      rows.push(row)
      appendFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), engine, version: lab.version, commit: process.env.LAB_COMMIT, page, load: loadavg()[0], ...row })}\n`)
    } catch (error) {
      bad++
      console.log(engine, way, "FAILED", String(error).slice(0, 600))
    }
    await Promise.race([lab.close(), Bun.sleep(5000)])
  }
}
await rm(dist, { recursive: true, force: true })
for (const [way] of ways) {
  const mine = rows.filter((row) => row.way === way)
  if (mine.length === 0) continue
  const lines = Array.from({ length: LINES }, (_, i) => mine.map(({ linesMs }) => linesMs[i]!))
  const spent = (what: string): number[] => mine.map(({ steps }) => steps.filter((step) => step.what === what).reduce((sum, { ms }) => sum + ms, 0))
  console.log(engine, way, `n ${mine.length}, lines`, lines.map((ms) => `${middle(ms)} (p95 ${middle(ms, 0.95)})`).join(", "), `| compile ${middle(spent("compile"))}, instance ${middle(spent("instance"))} | ahead ${middle(mine.map(({ aheadMs }) => aheadMs))}, busy ${middle(mine.map(({ aheadBusyMs }) => aheadBusyMs))} | ${middle(mine.map(({ mib }) => mib))} MiB`)
}
process.exit(bad)
