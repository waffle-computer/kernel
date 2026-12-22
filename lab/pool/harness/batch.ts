// Runs several lab pages as one queued job: bun batch.ts PLAN.json OUTDIR [--at-once N]
// Every part has its own time limit and its own result file, and a failed part does not stop the others.
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

interface Part {
  page: string
  /** The result is OUTDIR/<out>.json. */
  out: string
  /** Seconds before the part is stopped. */
  limit: number
  args?: string[]
  cases?: unknown[]
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { "at-once": { type: "string", default: "1" } } })
const FROZEN = process.env.LAB_FROZEN
const plan = (await Bun.file(positionals[0]!).json()) as Part[]
const outDir = resolve(positionals[1]!)
const GRACE_MS = 10_000

function command(part: Part): string[] {
  const runner = FROZEN ? join(FROZEN, "run.js") : join(import.meta.dir, "run.ts")
  const page = FROZEN ? part.page : join(import.meta.dir, "..", part.page)
  const cases = part.cases ? ["--cases", JSON.stringify(part.cases)] : []
  return [process.execPath, runner, page, "--out", join(outDir, `${part.out}.json`)].concat(cases, part.args ?? [])
}

async function run(part: Part): Promise<boolean> {
  const started = Date.now()
  const child = Bun.spawn(command(part), { stdout: "ignore", stderr: "inherit" })
  // Playwright closes its browsers on SIGTERM. SIGKILL is for a runner that does not end.
  const stop = setTimeout(() => child.kill("SIGTERM"), part.limit * 1000)
  const kill = setTimeout(() => child.kill("SIGKILL"), part.limit * 1000 + GRACE_MS)
  const code = await child.exited
  clearTimeout(stop)
  clearTimeout(kill)
  console.log(`${code === 0 ? "ok    " : `code ${code}`} ${part.out} ${((Date.now() - started) / 1000).toFixed(1)} s`)
  return code === 0
}

const waiting = plan.slice()
let failures = 0
async function lane(): Promise<void> {
  for (let part = waiting.shift(); part; part = waiting.shift()) if (!(await run(part))) failures++
}
await Promise.all(Array.from({ length: Number(values["at-once"]) }, lane))
process.exit(failures ? 1 : 0)
