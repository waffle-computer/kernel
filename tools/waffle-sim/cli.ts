import { join } from "node:path"
import { parseArgs } from "node:util"
import { runCampaign, type CampaignReport } from "./campaign.ts"
import { parseSeed, type Seed } from "./random.ts"
import type { AnySuite } from "./runner.ts"
import { JobKind, runWorker, suiteNamed, WORKER_ARGUMENT, type Job, type Usage } from "./shard.ts"
import { parseTrace } from "./trace.ts"
import { endOnSignals, runInWorker } from "./worker-process.ts"

const USAGE = `Usage: bun run sim [options]

  --suite NAME      run one suite instead of all of them
  --seed SEED       run one seed, such as 0x40
  --seeds FROM..TO  run every seed from FROM through TO (default 0..99)
  --jobs N          share the seeds between N processes (default 1)
  --mutant NAME     put a named defect into the code, and expect it to be found
  --trace FILE      repeat a recorded run and stop at the first difference
  --out DIR         where the traces of failures go`

const DEFAULT_SEEDS = "0..99"
const DEFAULT_OUT = join(import.meta.dir, "failures")
const BYTES_PER_MIB = 1024 * 1024

export interface CliOptions {
  readonly suites: readonly AnySuite[]
  /** Suites that run only when `--suite` asks for them. */
  readonly byName?: readonly AnySuite[]
  /** The file that was started, so that workers can start it again. */
  readonly main: string
}

function parseSeeds(text: string): readonly Seed[] {
  const [from, to] = text.split("..", 2)
  const first = parseSeed(from!)
  const last = parseSeed(to ?? from!)
  if (last < first) throw new Error(`No seeds in ${text}`)
  return Array.from({ length: Number(last - first) + 1 }, (_, index) => first + BigInt(index))
}

export function parseJobs(text: string): number {
  const jobs = Number(text)
  if (Number.isInteger(jobs) && jobs > 0) return jobs
  throw new Error(`Not a number of processes: ${text}`)
}

/** Host measurements. They are printed for people and are never part of a result. */
function describeUsage({ usages, runs }: CampaignReport): string {
  const longest = (read: (usage: Usage) => number): number => Math.max(0, ...usages.map(read))
  const runMs = longest((usage) => usage.runMs)
  const events = runs.reduce((total, run) => total + run.events, 0)
  const totalMs = usages.reduce((total, usage) => total + usage.runMs, 0)
  return [
    `built in ${longest((usage) => usage.prepareMs).toFixed(0)} ms`,
    `ran in ${runMs.toFixed(0)} ms`,
    `${((runs.length / runMs) * 1_000).toFixed(0)} seeds/s`,
    `${((totalMs / events) * 1_000).toFixed(1)} µs per event`,
    `peak ${(longest((usage) => usage.peakBytes) / BYTES_PER_MIB).toFixed(0)} MiB per process`,
  ].join(", ")
}

export function printCampaign(title: string, report: CampaignReport): void {
  const events = report.runs.reduce((total, run) => total + run.events, 0)
  console.log(`${title}: ${report.runs.length} seeds, ${events} events, hash ${report.hash}`)
  console.log(`  ${describeUsage(report)}`)
  for (const [name, seed] of report.witnesses) {
    if (seed !== "") console.log(`  reached ${name}, first with seed ${seed}`)
  }
  for (const [name, seeds] of report.unasked) console.log(`  met ${name} with ${seeds} seeds`)
  for (const { seed, violation, trace, minimized, minimizedEvents } of report.failures) {
    console.log(`  seed ${seed} fails ${violation.property}: ${violation.cause}`)
    console.log(`    ${violation.detail}`)
    console.log(`    trace ${trace}`)
    console.log(`    smallest case, ${minimizedEvents} events: bun run sim --trace ${minimized}`)
  }
  for (const problem of report.problems) console.log(`  FAILED: ${problem}`)
}

async function replay(main: string, path: string): Promise<boolean> {
  const { problem, runs } = await runInWorker(main, { kind: JobKind.REPLAY, path })
  if (problem !== undefined) {
    console.log(`${path} does not replay: ${problem}`)
    return false
  }
  const { end } = lastLine(parseTrace(await Bun.file(path).text()).lines)
  console.log(`${path}: ${runs[0]!.events} events repeated with hash ${runs[0]!.hash}, ${end}`)
  return true
}

function lastLine(lines: readonly string[]): { readonly end: string } {
  const { end, violation } = JSON.parse(lines.at(-1)!) as {
    readonly end: string
    readonly violation?: { readonly property: string; readonly cause: string }
  }
  return { end: violation ? `${end} ${violation.property}: ${violation.cause}` : end }
}

const allSuites = ({ suites, byName = [] }: CliOptions): readonly AnySuite[] =>
  suites.concat(byName)

async function runCommand(options: CliOptions, args: readonly string[]): Promise<boolean> {
  const { suites, main } = options
  const { values } = parseArgs({
    args: args.slice(),
    options: {
      suite: { type: "string" },
      seed: { type: "string" },
      seeds: { type: "string", default: DEFAULT_SEEDS },
      jobs: { type: "string", default: "1" },
      mutant: { type: "string" },
      trace: { type: "string" },
      out: { type: "string", default: DEFAULT_OUT },
      help: { type: "boolean" },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return true
  }
  if (values.trace !== undefined) return replay(main, values.trace)
  const { mutant, out } = values
  const chosen =
    values.suite === undefined ? suites : [suiteNamed(allSuites(options), values.suite)]
  const seeds = parseSeeds(values.seed ?? values.seeds)
  const jobs = parseJobs(values.jobs)
  let passed = true
  for (const suite of chosen) {
    const requireCoverage = values.seed === undefined
    const report = await runCampaign({ main, suite, mutant, seeds, jobs, out, requireCoverage })
    printCampaign(mutant === undefined ? suite.name : `${suite.name} with ${mutant}`, report)
    passed &&= report.problems.length === 0
  }
  return passed
}

/** The simulator's command line, for the suites a program registers. */
export async function main(options: CliOptions): Promise<void> {
  const [first, second] = process.argv.slice(2)
  if (first === WORKER_ARGUMENT) return runWorker(allSuites(options), JSON.parse(second!) as Job)
  endOnSignals()
  try {
    if (!(await runCommand(options, process.argv.slice(2)))) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    console.error(USAGE)
    process.exitCode = 1
  }
}
