import { join } from "node:path"
import { isKnown } from "./known.ts"
import {
  type AnySuite,
  formatSeed,
  MANY_MEMORIES,
  printCampaign,
  runCampaign,
  type Seed,
} from "./engine.ts"
import type { Search } from "./lock/scripted.ts"
import { Outcome, outcomeOf, type Said, togetherOf } from "./outcome.ts"

/** What the processes of a campaign start. It knows every suite. */
const MAIN = join(import.meta.dir, "main.ts")
/** So many seeds for each process at first, and twice as many as long as a batch takes less than this. */
const [FIRST_BATCH, BATCH_MS] = [10, 20_000] as const

export interface LongRun {
  /** The first of the ordinary seeds. */
  readonly seed: Seed
  /** So many processes share every part. */
  readonly jobs: number
  /** Each part ends after so long, whatever is left of it. */
  readonly seconds: number
  /** Where the traces of failures go. */
  readonly out: string
}
export interface Part {
  readonly name: string
  /** When something was wrong, it has said what, and how to repeat it. */
  run(run: LongRun): Promise<Outcome>
}

const seedsFrom = (first: Seed, count: number): readonly Seed[] =>
  Array.from({ length: count }, (_, i) => first + BigInt(i))

/** Growing batches of a suite's seeds. `take` gets each of them and says whether to go on. */
async function inBatches(
  { jobs, seconds }: LongRun,
  count: number,
  take: (from: number, size: number) => Promise<boolean>,
): Promise<number> {
  const end = performance.now() + seconds * 1000
  let [done, batch] = [0, jobs * FIRST_BATCH]
  while (done < count && performance.now() < end) {
    const size = Math.min(batch, count - done)
    const started = performance.now()
    if (!(await take(done, size))) break
    done += size
    if (performance.now() - started < BATCH_MS) batch *= 2
  }
  return done
}

/** The next `count` seeds of a suite. All of them have to pass, and together to reach every rare state. */
export const seedsOf = (suite: AnySuite, count: number): Part => ({
  name: suite.name,
  async run(run) {
    const { seed, jobs, out } = run
    const reached = new Set<string>()
    const checked = new Set<string>()
    const known = new Map<string, number>()
    let isRight = true
    const done = await inBatches(run, count, async (from, size) => {
      const seeds = seedsFrom(seed + BigInt(from), size)
      const report = await runCampaign({
        main: MAIN,
        suite,
        seeds,
        jobs,
        out,
        requireCoverage: false,
      })
      for (const [state, witness] of report.witnesses) if (witness !== "") reached.add(state)
      for (const { coverage } of report.runs)
        for (const check of Object.keys(coverage.always)) checked.add(check)
      for (const [state, count] of Array.from(report.unasked).filter(([state]) => isKnown(state)))
        known.set(state, (known.get(state) ?? 0) + count)
      isRight = report.problems.length === 0
      if (!isRight) printCampaign(suite.name, report)
      return isRight
    })
    const missing = suite.sometimes
      .filter((state) => !reached.has(state))
      .concat(suite.always.filter((check) => !checked.has(check)))
    console.log(`  ${done} seeds from ${formatSeed(seed)} pass`)
    for (const [state, seeds] of known) console.log(`  met ${state} with ${seeds} of them`)
    if (!isRight || done === 0) return Outcome.FAILED
    if (done < count) console.log(`  cut off after ${done} of ${count} seeds`)
    if (done < count || missing.length === 0) return outcomeOf(done === count, run.seconds)
    console.log(`  FAILED: never reached or checked ${missing.join(", ")}`)
    return Outcome.FAILED
  },
})

/** Some of the first `most` seeds find a planted fault. They are always the same ones, so only a change of the code can miss it. */
export const faultIn = (suite: AnySuite, fault: string, most: number, main = MAIN): Part => ({
  name: `${suite.name} finds ${fault}`,
  async run(run) {
    const { jobs, out } = run
    const { caughtBy } = suite.mutants.find(({ name }) => name === fault)!
    let found: string | undefined
    let isRight = true
    const done = await inBatches(run, most, async (from, size) => {
      const report = await runCampaign({
        main,
        suite,
        mutant: fault,
        seeds: seedsFrom(BigInt(from), size),
        jobs,
        out,
        requireCoverage: false,
        maxShrinkRuns: 0,
      })
      found = report.failures.find(({ violation }) => violation.property === caughtBy)?.seed
      isRight = report.unfinished.length === 0
      if (!isRight) printCampaign(`${suite.name} with ${fault}`, report)
      return isRight && found === undefined
    })
    if (!isRight || (done === 0 && found === undefined)) return Outcome.FAILED
    console.log(found ? `  first with seed ${found}` : `  ${done} seeds do not find it`)
    if (found !== undefined) return Outcome.COMPLETE
    if (done === most) return Outcome.FAILED
    console.log(`  cut off after ${done} of ${most} seeds`)
    return outcomeOf(false, run.seconds)
  },
})

/** A process that goes through its share of a list. */
class Share {
  private said: Outcome | undefined
  private readonly child: Bun.Subprocess
  constructor(
    private readonly name: string,
    command: readonly string[],
  ) {
    this.child = Bun.spawn([process.execPath].concat(command), {
      env: { ...process.env, ...MANY_MEMORIES },
      stdio: ["ignore", "inherit", "inherit"],
      ipc: (message) => {
        this.said = (message as Said).outcome
      },
    })
  }
  kill(): void {
    this.child.kill()
  }
  /** Its exit code alone doesn't show whether it is through. */
  async outcome(): Promise<Outcome> {
    const code = await this.child.exited
    if (code !== 0) return Outcome.FAILED
    if (this.said === undefined)
      console.log(`  FAILED: ${this.name} ended without a word on whether it is through`)
    return this.said ?? Outcome.FAILED
  }
}

/**
 * A program that goes through a fixed list of its own. Its processes share it by `--part I/N`, and each says at its end how far it has
 * come, see `conclude`. Each ends with an error at the first thing that is wrong, and that ends the others too.
 */
export const listOf = (name: string, program: string, ...args: readonly string[]): Part => ({
  name,
  async run({ jobs, seconds }) {
    const shares = Array.from({ length: jobs }, (_, i) => {
      const part = `${i}/${jobs}`
      const command = [program, "--part", part, "--seconds", `${seconds}`].concat(args)
      return new Share(`part ${part}`, command)
    })
    const endAll = (): void => {
      for (const share of shares) share.kill()
    }
    process.once("exit", endAll)
    const outcomes = await Promise.all(
      shares.map(async (share) => {
        const outcome = await share.outcome()
        if (outcome === Outcome.FAILED) endAll()
        return outcome
      }),
    )
    process.off("exit", endAll)
    return togetherOf(outcomes, seconds)
  },
})

const TRY_ORDERS = join(import.meta.dir, "try-orders.ts")
/** All orders of these searches. */
export const ordersOf = (what: string, searches: Readonly<Record<string, Search>>): Part =>
  listOf(`orders of ${what}`, TRY_ORDERS, ...Object.keys(searches))

/** One part after the other, until one fails. */
export async function runParts(parts: readonly Part[], run: LongRun): Promise<Outcome> {
  const started = performance.now()
  const spent = (): string => ((performance.now() - started) / 1000).toFixed(0)
  const outcomes: Outcome[] = []
  for (const { name, run: work } of parts) {
    console.log(`${spent()} s: ${name}`)
    const outcome = await work(run)
    outcomes.push(outcome)
    if (outcome !== Outcome.FAILED) continue
    console.log(`${name} has failed, so the rest does not run`)
    return outcome
  }
  const whole = outcomes.filter((outcome) => outcome === Outcome.COMPLETE).length
  const together = togetherOf(outcomes, run.seconds)
  console.log(`${spent()} s: ${together}, ${whole} of ${parts.length} parts went through all`)
  return together
}
