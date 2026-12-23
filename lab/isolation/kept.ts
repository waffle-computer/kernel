/**
 * Whether one run of a program leaves anything for the next run in the same instance. Random programs print a digest of
 * all their state and then change everything they can. Usage: bun kept.ts [FIRST] [COUNT] [SECONDS]
 */
import { boot } from "../combined/check.ts"
import { sh } from "../combined/driver.ts"
import { Random } from "./fuzz-program.ts"
import { dirtyProgram } from "./kept-program.ts"

const [first = 1, count = 400, seconds = 60] = process.argv.slice(2).map(Number)
const PER_KERNEL = 20
const SCRIPT = "for i in 1 2 3; do /work/k 2>/dev/null; echo $?; done"
const NONE = { slots: 0, pages: 0, grown: 0 }
const open = async () => ({ kept: await boot(undefined, { diagnostic: () => {}, checked: true }), fresh: await boot(undefined, { diagnostic: () => {}, kept: NONE }) })

let hosts = await open()
let bad = 0
let done = 0
let reused = 0
const statuses = new Map<string, number>()
const end = performance.now() + seconds * 1000
for (let seed = first; seed < first + count && performance.now() < end; seed++, done++) {
  if (done > 0 && done % PER_KERNEL === 0) hosts = await open()
  const { bytes, what } = dirtyProgram(new Random(seed))
  const runs: string[] = []
  const before = hosts.kept.slots.counts.reused
  const wrongBefore = hosts.kept.slots.counts.wrong.length
  for (const host of [hosts.fresh, hosts.kept]) {
    host.files.actFor(0, 0)
    await host.files.put("/work/k", bytes, 0o755)
    const { out } = await sh(host, SCRIPT)
    runs.push(out)
  }
  reused += hosts.kept.slots.counts.reused - before
  const [fresh, kept] = runs as [string, string]
  const each = kept.length / 3
  const same = kept === fresh && kept.slice(0, each).repeat(3) === kept
  const status = kept.trim().split("\n").at(-1)!
  statuses.set(status, (statuses.get(status) ?? 0) + 1)
  const wrong = hosts.kept.slots.counts.wrong.slice(wrongBefore)
  if (same && wrong.length === 0) continue
  bad++
  console.log(`WRONG seed ${seed}: ${what}\n  new instances: ${JSON.stringify(fresh)}\n  kept instance: ${JSON.stringify(kept)}\n  ${wrong.join("; ")}`)
}
console.log(`${done} programs from seed ${first}, ${reused} runs in kept instances (the shell's among them), ${bad} saw what an earlier run left. How they ended:`, JSON.stringify(Object.fromEntries(statuses)))
process.exit(Math.min(bad, 100))
