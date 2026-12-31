/** Reads the command line. */
import { parseArgs } from "node:util"
import { availableParallelism } from "node:os"
import { divided } from "./divided.ts"
import { Engine, isBrowser, Kernel, matchesCase, When } from "./names.ts"
import { partsFor } from "./suite.ts"
import { loadOf, SECONDS_IN_CI } from "./suite-seconds.ts"
import { listed, SUITES } from "./suites.ts"

export interface Job {
  readonly suite: string
  readonly engine: Engine
  readonly kernel: Kernel
  readonly part: string
}
export interface Command {
  readonly jobs: readonly Job[]
  readonly wanted: readonly string[]
  readonly sideBySide: number
  /** For the whole run. */
  readonly limitMs: number
  /** For each case that is known to fail. */
  readonly knownLimitMs?: number | undefined
  readonly json?: string | undefined
}
export class UsageError extends Error {}

const ALL = "all"
const BOTH = "both"
/** Every engine that needs a browser and that this computer has through Playwright. */
const BROWSERS = "browsers"
const MINUTE_MS = 60_000
const SECOND_MS = 1000
const DEFAULT_MINUTES = 30
/** A browser with a kernel keeps about four processors busy. */
const PROCESSORS_EACH = 4

export const USAGE = `Usage: bun tests/kernel/run.ts SUITE ENGINE [KERNEL] [CASE]... [--times N] [--side-by-side N] [--share N/M] [--minutes N] [--known-seconds N] [--json FILE]

  SUITE    one of the suites below, several with commas, or all.
           change is those that CI runs on every change, night the others
  ENGINE   linux, bun, chromium, firefox, webkit, safari, several with commas, or browsers
  KERNEL   new (when nothing is said), today for the one before it, or both
  CASE     words from the names of the wanted cases
  --times  runs all of it so often, each time in new browsers
  --share  1/2 runs one half of all that and 2/2 the other, each suite in one of them. They take about as long
  --known-seconds
           ends each case that is known to fail after so long, as CI does. To see whether such a case is
           right now, leave it out

`
export function listSuites(): string {
  const width = Math.max(...listed.map((name) => name.length))
  return listed
    .map((name) => {
      const { about, engines, kernels, when } = SUITES[name]!
      const where = `${engines.join(", ")}; ${kernels.join(" and ")}; ${when}`
      return `  ${name.padEnd(width)}  ${about}\n  ${" ".repeat(width)}  ${where}\n`
    })
    .join("")
}

const optionsOf = (argv: readonly string[]) =>
  parseArgs({
    args: Array.from(argv),
    allowPositionals: true,
    options: {
      times: { type: "string" },
      "side-by-side": { type: "string" },
      share: { type: "string" },
      minutes: { type: "string" },
      "known-seconds": { type: "string" },
      json: { type: "string" },
    },
  })

export function readCommand(argv: readonly string[]): Command {
  const { values, positionals } = optionsOf(argv)
  const [suites, engines, ...rest] = positionals
  if (!suites || !engines) throw new UsageError("Which suite, and which engine?")
  const isKernel = rest[0] === BOTH || Object.values<string | undefined>(Kernel).includes(rest[0])
  const kernels = kernelsOf(isKernel ? rest[0]! : Kernel.New)
  const wanted = isKernel ? rest.slice(1) : rest
  const group = groupOf(suites)
  const all = (group ?? suites.split(",")).flatMap((name) =>
    jobsOf(name, enginesOf(engines), kernels, group && suites),
  )
  const once = values.share === undefined ? all : shareOf(all, values.share)
  const jobs = Array.from({ length: numberOf(values.times, 1) }, () => once).flat()
  if (jobs.length === 0) throw new UsageError("No suite runs there")
  return {
    jobs,
    wanted,
    sideBySide: numberOf(values["side-by-side"], usualSideBySide()),
    limitMs: numberOf(values.minutes, DEFAULT_MINUTES) * MINUTE_MS,
    knownLimitMs: knownLimitOf(values["known-seconds"]),
    json: values.json,
  }
}
/** Some suites discover cases only while running. Only refuse a filter when every suite can rule it out. */
export async function mayMatch({ jobs, wanted }: Command): Promise<boolean> {
  if (wanted.length === 0) return true
  for (const suite of new Set(jobs.map((job) => job.suite))) {
    const names = SUITES[suite]!.caseNames
    if (!names) return true
    for (const name of await names(wanted)) if (matchesCase(name, wanted)) return true
  }
  return false
}
/** The suites that one word stands for. */
function groupOf(word: string): readonly string[] | undefined {
  if (word === ALL) return listed
  if (!Object.values<string>(When).includes(word)) return undefined
  return listed.filter((name) => SUITES[name]!.when === word)
}
const usualSideBySide = (): number =>
  Math.max(1, Math.floor(availableParallelism() / PROCESSORS_EACH))

function numberOf(text: string | undefined, usual: number): number {
  const value = text === undefined ? usual : Number(text)
  if (!(value > 0)) throw new UsageError(`${text} is not a number above 0`)
  return value
}
/** What `share` has of all jobs. Whoever runs another share divides them in the same way, so each job is in one of them. */
function shareOf(all: readonly Job[], share: string): Job[] {
  const [at, count] = (/^([1-9]\d*)\/([1-9]\d*)$/.exec(share) ?? []).slice(1).map(Number)
  if (at === undefined || count === undefined || at > count)
    throw new UsageError(`${share} is not a share such as 1/2`)
  const loadOfJob = ({ suite, engine }: Job): string => loadOf(suite, engine)
  const shares = divided(all.map(loadOfJob), SECONDS_IN_CI, count)
  return all.filter((job) => shares.get(loadOfJob(job)) === at - 1)
}
const knownLimitOf = (seconds: string | undefined): number | undefined =>
  seconds === undefined ? undefined : numberOf(seconds, 0) * SECOND_MS
function kernelsOf(word: string): readonly Kernel[] {
  return word === BOTH ? Object.values(Kernel) : [word as Kernel]
}
function enginesOf(words: string): readonly Engine[] {
  return words.split(",").flatMap((word) => {
    if (word === BROWSERS)
      return Object.values(Engine).filter((one) => isBrowser(one) && one !== Engine.Safari)
    if (!Object.values<string>(Engine).includes(word))
      throw new UsageError(`No engine is called ${word}`)
    return [word as Engine]
  })
}
/** What a suite has of the wanted combinations. To have none is an error, unless one word stood for several suites. */
function jobsOf(
  name: string,
  engines: readonly Engine[],
  kernels: readonly Kernel[],
  group: string | undefined,
): Job[] {
  const suite = SUITES[name]
  if (!suite) throw new UsageError(`No suite is called ${name}`)
  const jobs = engines
    .filter((engine) => suite.engines.includes(engine))
    .flatMap((engine) =>
      kernelsFor(engine, kernels)
        .filter((kernel) => suite.kernels.includes(kernel))
        .flatMap((kernel) =>
          partsFor(suite, engine, group).map((part) => ({ suite: name, engine, kernel, part })),
        ),
    )
  if (jobs.length === 0 && group === undefined) throw new UsageError(`${name} doesn't run there`)
  return jobs
}
/** Linux has its own kernel. Today's doesn't start in Safari's driver: "The object can not be cloned". */
function kernelsFor(engine: Engine, kernels: readonly Kernel[]): readonly Kernel[] {
  if (engine === Engine.Linux) return kernels.slice(0, 1)
  return engine === Engine.Safari ? kernels.filter((kernel) => kernel === Kernel.New) : kernels
}
