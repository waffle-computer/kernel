/**
 * Where the time goes when a program copies files and then waits for the disk.
 * Usage: bun sync.ts ENGINE LABEL [ROUNDS] [small|board]. `board` has the scoreboard's tree, 200 files of 6 KB, and does what
 * its case does between two rounds.
 */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium", label = "", rounds = "20", kind = "small"] = process.argv.slice(2) as [Engine, string?, string?, string?]
const BOARD_TREE = "for d in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19; do mkdir -p tree/d$d; for f in 0 1 2 3 4 5 6 7 8 9; do seq 100000 100850 >tree/d$d/f$f.txt; done; done; sync"
const BOARD_CASES = { "copy 200 files of 6 KB and sync": ["if [ -d t ]; then cat t/d*/f*.txt >o; sha256sum o >o1; fi; rm -rf t; sync", "cp -r tree t && sync"] } as const
const TREE = "for d in 0 1 2 3 4 5 6 7 8 9; do mkdir -p tree/d$d; for f in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19; do seq $d$f 1000 >tree/d$d/f$f.txt; done; done; sync"
const CASES: Readonly<Record<string, readonly [before: string, script: string]>> = {
  "copy 200 files and sync": ["rm -rf t; sync", "cp -r tree t && sync"],
  "create 20 files and sync": ["rm -rf n; mkdir n; sync", "for f in 0 1 2 3 4 5 6 7 8 9; do echo $f >n/$f; echo $f >n/x$f; done; sync"],
}
type Numbers = Readonly<Record<"commits" | "writeUs" | "flushUs" | "logBytes", number>>
const median = (list: readonly number[]): number => list.toSorted((a, b) => a - b)[list.length >> 1]!

const lab = await openLab(engine)
await lab.call("boot", { volume: "sync", host: { spread: "none" } })
const isBoard = kind === "board"
await lab.call("sh", isBoard ? BOARD_TREE : TREE)
for (const [name, [before, script]] of Object.entries<readonly [string, string]>(isBoard ? BOARD_CASES : CASES)) {
  const rows: { ms: number; commits: number; writeMs: number; flushMs: number; mib: number }[] = []
  for (let i = 0; i < Number(rounds); i++) {
    await lab.call("sh", before)
    const from = await lab.call<Numbers>("disk")
    const { ms, status } = await lab.call<{ ms: number; status: number }>("sh", script)
    if (status !== 0) throw new Error(`${script}: ${status}`)
    // The disk Worker notes its numbers just before it answers.
    const to = await lab.call<Numbers>("disk")
    rows.push({ ms, commits: to.commits - from.commits, writeMs: (to.writeUs - from.writeUs) / 1000, flushMs: (to.flushUs - from.flushUs) / 1000, mib: (to.logBytes - from.logBytes) / 2 ** 20 })
  }
  const of = (key: keyof (typeof rows)[number]): number => Math.round(median(rows.map((row) => row[key])) * 100) / 100
  console.log(JSON.stringify({ label, engine, version: lab.version, name, rounds: rows.length, ms: of("ms"), commits: of("commits"), writeMs: of("writeMs"), flushMs: of("flushMs"), mib: of("mib"), all: rows }))
}
await Promise.race([lab.close(), Bun.sleep(5000)])
process.exit(0)
