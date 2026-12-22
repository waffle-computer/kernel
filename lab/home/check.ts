/** Run shell commands on the one-Worker kernel under Bun or Node and compare their output. */
import { readFile } from "node:fs/promises"
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { abuse, grow } from "./abuse.ts"
import { CASES } from "./cases.ts"
import { Kernel } from "./kernel.ts"
import { loadPrograms, type ProgramRow } from "./load.ts"
import { loop, sh } from "./shell.ts"

const DIR = "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43"
const wafflify = new URL("file:///work/worktrees/waffle/redesign-home/packages/waffle/dist/interrupt/wafflify.wasm")

const lines: string[] = []

export async function boot(borrow = true): Promise<Kernel> {
  const kernel = new Kernel({
    borrow,
    meteredCalls: Number(process.env.METERED ?? 0),
    askTurn: (turn) => void setImmediate(turn),
    gated: process.env.GATED !== "0",
    pooled: process.env.POOLED === "1",
    shared: process.env.SHARED === "1",
    synthesizer: async () => {
      const synthesize = await loadWafflifyCompanion(wafflify)
      return (source) => synthesize(source).bytes
    },
    trace: process.env.TRACE ? (line) => process.stderr.write(line) : process.env.KEEP ? (line) => void lines.push(line) : undefined,
    diagnostic: (text) => process.stderr.write(text),
  })
  const manifest = JSON.parse(await readFile(`${DIR}/manifest.json`, "utf8")) as { programs: ProgramRow[] }
  await loadPrograms(kernel, manifest.programs, async (id) => new Uint8Array(await readFile(`${DIR}/${id}.wasm`)))
  const guest = process.env.GUEST ?? "/work/tmp/wh/guests/guest.wasm"
  kernel.tree.install("/usr/bin/guest", new Uint8Array(await readFile(guest)), 0o755)
  return kernel
}
async function checkAll(kernel: Kernel): Promise<number> {
  let bad = 0
  for (const [script, out, status = 0] of CASES) {
    const hang = setTimeout(() => {
      console.log("HANG", script, kernel.describe())
      process.exit(1)
    }, 5000)
    lines.length = 0
    const got = await sh(kernel, script)
    clearTimeout(hang)
    if (got.out === out && got.status === status && kernel.processCount === 0) continue
    bad++
    process.stderr.write(lines.filter((line) => !/gone|deliverable/.test(line)).join(""))
    console.log("BAD", JSON.stringify(script), JSON.stringify(got), "expected", JSON.stringify(out), kernel.processCount, kernel.describe())
  }
  console.log(`${CASES.length - bad} of ${CASES.length} right`, JSON.stringify(kernel.counters))
  return bad
}

if (import.meta.main) {
  const kernel = await boot(process.env.BORROW !== "0")
  if (process.env.ABUSE) {
    console.log(JSON.stringify(await abuse(kernel), (key, value) => (key === "runsMs" ? undefined : value), 1))
    for (const mib of [64, 512, 1024]) console.log(JSON.stringify(await grow(kernel, mib)))
    process.exit(0)
  }
  const scripts = process.argv.slice(2)
  if (scripts.length === 0 && !process.env.LOOP) process.exit(await checkAll(kernel))
  for (const script of scripts) {
    const started = performance.now()
    const result = await sh(kernel, script)
    console.log(JSON.stringify(script), (performance.now() - started).toFixed(2), "ms", JSON.stringify(result), JSON.stringify(kernel.counters))
  }
  if (process.env.LOOP) console.log(JSON.stringify(await loop(kernel, process.env.LOOP, 200, 10, process.env.PHASES !== undefined)), "memories made", kernel.memories.made, "lent again", kernel.memories.lent)
  process.exit(0)
}
