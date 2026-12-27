/** Runs the seeds of a suite for several threads, and says of each what a run in a `World` says. */
import { canonical, sha256 } from "../canonical.ts"
import { errorCause } from "../errors.ts"
import { PropertyLedger, sameFailure, type Violation } from "../properties.ts"
import { formatSeed, parseSeed, type Seed } from "../random.ts"
import { mutantNamed, type Runner, type RunReport } from "../run.ts"
import { type RecordedTrace, type ThreadEvent, TraceWriter, Verdict } from "../trace.ts"
import { caseOf } from "./cases.ts"
import { buildCode } from "./code.ts"
import { End } from "./control.ts"
import { type Case, Lab, type Outcome } from "./lab.ts"
import { Op } from "./realm.ts"
import { shortest } from "./shrink.ts"
import { Happened } from "./subject.ts"
import type { ThreadSuite } from "./suite.ts"

/** Checks that every run makes by itself. */
export const ThreadProperty = {
  /** No actor threw, or left a rejection unhandled, and neither did the setup or the checks after the run throw. */
  NO_ERROR: "threads.no-error",
  /** Everybody comes to an end, unless somebody ended them. */
  PROGRESS: "threads.progress",
} as const

/** After it there may be a stack. That is not as deep in each run, and names the program by an address that is new in each process. */
const firstLineOf = (message: string): string => message.split("\n", 1)[0]!
/** Two runs seldom have the same numbers in their errors. */
const causeOf = (message: string): string => firstLineOf(message).replaceAll(/\d+/g, "#")
/** What a trace says of an error has to be the same when it is replayed. The report has the whole message. */
function forTrace(violation: Violation | undefined): Violation | undefined {
  if (violation?.property !== ThreadProperty.NO_ERROR) return violation
  return { ...violation, detail: firstLineOf(violation.detail) }
}
/** The code under test may also fail when the checks ask it something. Then the run has failed, and its seed repeats that. */
function check<Plan>(
  { subject, alone }: Lab<Plan>,
  outcome: Outcome<Plan>,
  rules: PropertyLedger,
): void {
  try {
    subject.check(rules, outcome, alone)
  } catch (error) {
    const message = errorCause(error)
    rules.always(ThreadProperty.NO_ERROR, false, causeOf(message), message)
  }
}
/** The checks of a run that is over. */
function judge<Plan>(
  lab: Lab<Plan>,
  outcome: Outcome<Plan>,
): Pick<RunReport, "violation" | "coverage"> {
  const { end, message } = outcome
  const rules = new PropertyLedger()
  rules.always(ThreadProperty.NO_ERROR, end !== End.THREW, causeOf(message), message)
  if (end !== End.THREW) {
    const why = end === End.STUCK ? "nobody can go on" : "it goes on for ever"
    rules.always(ThreadProperty.PROGRESS, end === End.FINISHED, why, message)
  }
  if (end === End.FINISHED) check(lab, outcome, rules)
  return { violation: rules.violation, coverage: rules.coverage() }
}

const isRust = (file: string): boolean => file.endsWith(".rs")
/** Builds the suite, with or without a defect. `added` are the names that its program may use besides those of a browser. */
export async function buildSuite<Plan>(suite: ThreadSuite<Plan>, mutant?: string) {
  const { program, globals } = suite
  const added = globals?.names ?? []
  const changes = suite.changes.concat(mutantNamed(suite, mutant) ?? [])
  const inRust = changes.filter(({ file }) => isRust(file))
  if (inRust.length > 0 && !suite.wasm)
    throw new Error(
      `Suite ${suite.name} has no code in Rust, and ${inRust[0]!.name} is a change of it`,
    )
  const code = await buildCode(
    program,
    changes.filter(({ file }) => !isRust(file)),
    added,
  )
  return { code, added, wasm: await suite.wasm?.(inRust) }
}
/** Starts its threads too. */
export async function openLab<Plan>(
  suite: ThreadSuite<Plan>,
  mutant?: string,
): Promise<{ readonly lab: Lab<Plan>; readonly build: string }> {
  const { code, added, wasm } = await buildSuite(suite, mutant)
  const build = wasm ? sha256(code.fingerprint + wasm.fingerprint) : code.fingerprint
  return { lab: await Lab.open<Plan>(code, suite.actors, added, wasm), build }
}

export class ThreadRunner<Plan> implements Runner {
  private constructor(
    private readonly suite: ThreadSuite<Plan>,
    private readonly mutant: string | undefined,
    private readonly build: string,
    /** For whoever needs more of a run than what it reports. */
    readonly lab: Lab<Plan>,
  ) {}
  static async open<Plan>(suite: ThreadSuite<Plan>, mutant?: string): Promise<ThreadRunner<Plan>> {
    const { lab, build } = await openLab(suite, mutant)
    return new ThreadRunner(suite, mutant, build, lab)
  }
  close(): void {
    this.lab.close()
  }

  async runSeed(seed: Seed): Promise<RunReport> {
    const report = this.runCase(seed, caseOf(this.suite, seed))
    // Whoever has started this process hears of each seed.
    await Bun.sleep(0)
    return report
  }
  /** One that somebody has made. The seed only names it. */
  runCase(seed: Seed, one: Case<Plan>): RunReport {
    const outcome = this.lab.run(one)
    const report = this.report(seed, one, outcome)
    const { violation } = report
    return violation ? this.withEvents(seed, one, outcome.hash, violation) : report
  }
  async shrink(
    seed: Seed,
    { violation }: RunReport,
    tried: () => void,
    maxRuns: number,
  ): Promise<RunReport> {
    const { lab, suite } = this
    const found = caseOf(suite, seed)
    let runs = 0
    const smallest = await shortest(suite, found, lab.run(found), async (one) => {
      if (runs >= maxRuns) return undefined
      runs++
      const outcome = lab.run(one)
      tried()
      await Bun.sleep(0)
      return { outcome, isSame: sameFailure(judge(lab, outcome).violation, violation) }
    })
    return this.withEvents(seed, smallest, lab.run(smallest).hash, violation)
  }
  async replay({ subject, lines }: RecordedTrace): Promise<RunReport> {
    const one = subject.input as Case<Plan>
    const outcome = this.lab.run(one, true)
    return this.report(parseSeed(subject.seed), one, outcome, this.eventsOf(outcome), lines)
  }

  /**
   * Runs a failed case once more, and this time writes down what it does. The checks have to say the same again. They come after the
   * last access, so the hash doesn't show an error in them that happens only once.
   */
  private withEvents(
    seed: Seed,
    one: Case<Plan>,
    hash: string,
    violation: Violation | undefined,
  ): RunReport {
    const outcome = this.lab.run(one, true)
    const name = `a case of seed ${formatSeed(seed)}`
    if (outcome.hash !== hash) throw new Error(`${name} gave another run the second time`)
    const report = this.report(seed, one, outcome, this.eventsOf(outcome))
    if (sameFailure(violation, report.violation)) return report
    throw new Error(`${name} did not fail in the same way again: ${JSON.stringify(violation)}`)
  }
  private report(
    seed: Seed,
    one: Case<Plan>,
    outcome: Outcome<Plan>,
    events: Iterable<ThreadEvent> = [],
    expected?: readonly string[],
  ): RunReport {
    const { suite, mutant, build, lab } = this
    const { violation, coverage } = judge(lab, outcome)
    const { steps, clock, hash: accesses } = outcome
    const verdict = violation ? Verdict.FAILED : Verdict.PASSED
    const subject = { suite: suite.name, seed: formatSeed(seed), mutant, input: one, build }
    const said = forTrace(violation)
    const end = { end: verdict, events: steps, at: clock, accesses, violation: said, coverage }
    const trace = new TraceWriter(expected)
    trace.begin(subject)
    for (const event of events) trace.event(event)
    trace.end(end)
    // Without the events, so that it is the same whether they were written down or not. The end has a hash of them.
    const hash = sha256(canonical([subject, end]))
    return { verdict, violation, coverage, events: steps, lines: trace.lines, hash }
  }
  /** The accesses, and between them what the program and the scheduler have noted. */
  private *eventsOf({ notes }: Outcome<Plan>): Generator<ThreadEvent> {
    const { nameOf, noteOf } = this.lab.subject
    const said = notes.map(({ actor, kind, step, a, b, d }) => {
      const what = Happened[kind] ?? noteOf?.(kind) ?? `note ${kind}`
      return { actor, step, what, value: [a, b, d] }
    })
    let next = 0
    for (const { actor, op, memory, address, value, step, own } of this.lab.accesses()) {
      for (; next < said.length && said[next]!.step < step; next++) yield said[next]!
      const word = nameOf?.(memory, address) ?? `${memory}:${address}`
      yield { actor, step, own, what: Op[op]!, word, value }
    }
    yield* said.slice(next)
  }
}
