/** Lists of orders: cases in which somebody has written down when one thread goes on after another. */
import {
  type Access,
  type Case,
  type Outcome,
  Policy,
  type RunReport,
  type Switch,
  ThreadRunner,
  type ThreadSuite,
} from "../engine.ts"

/** Makes the cases of one plan. Each depends on what the ones before it have done. */
export class Scripted<Plan> {
  /** Decides what a script leaves open, such as when a browser has stopped a Worker. */
  protected seed = 1
  constructor(
    protected readonly runner: ThreadRunner<Plan>,
    protected readonly suite: ThreadSuite<Plan>,
    protected readonly plan: Plan,
    private readonly first: number,
  ) {}
  protected caseWith(switches: readonly Switch[], more: Partial<Case<Plan>> = {}): Case<Plan> {
    const { suite, first, seed } = this
    const { plan = this.plan } = more
    return {
      seed,
      plan,
      actors: suite.actorsOf(plan),
      globals: suite.globals!.valuesFor(plan),
      schedule: { policy: Policy.SCRIPT, first, switches },
      deaths: [],
      pauses: [],
      stepMs: suite.stepMs,
      limit: suite.limit,
      ...more,
    }
  }
  /** Afterwards `accesses` has what it did. */
  protected run(one: Case<Plan>): Outcome<Plan> {
    const outcome = this.runner.lab.run(one, true)
    if (outcome.steps === 0) throw new Error(`no run to make orders from: ${outcome.message}`)
    return outcome
  }
  protected accesses(): Iterable<Access> {
    const { lab } = this.runner
    // A list made from the rest would leave orders out, and nobody would see it.
    if (lab.forgotten > 0)
      throw new Error(
        `the run is too long to make orders from, its first ${lab.forgotten} accesses are lost`,
      )
    return lab.accesses()
  }
}

interface OrdersReport {
  readonly runs: number
  /** False when the time was over before the end of the list. */
  readonly isWhole: boolean
  /** The first run that went wrong ends the search. */
  readonly failure: RunReport | undefined
  /** What no run has come to although the search is made for it. Only the whole list can say that. */
  readonly missing: readonly string[]
}
type Share = readonly [part: number, parts: number]
const ALL: Share = [0, 1]
interface OrdersOptions {
  readonly mutant?: string | undefined
  readonly seconds?: number
  /** Only every Nth order, from the Ith on, so that several processes can share a long list. */
  readonly share?: Share
}
export interface Search {
  /** The name of the suite whose cases these are. */
  readonly suite: string
  /** Every order of the list, or as many as there is time for. */
  tryAll(options?: OrdersOptions): Promise<OrdersReport>
}

/** What at least one run must have come to. A list that comes to nothing has tested nothing, so each names something. */
export type Reaches = readonly [string, ...string[]]
type CasesOf<Plan> = (runner: ThreadRunner<Plan>) => Iterable<Case<Plan>>
interface Part<Plan> {
  readonly casesOf: CasesOf<Plan>
  readonly reaches: Reaches
}
/** The list itself. An empty one would pass without a single run, so it is refused. */
export function notEmpty<One>(list: readonly One[]): readonly One[] {
  if (list.length === 0) throw new Error("A list of orders has nothing to try")
  return list
}
/** Each part has to reach the same moments. */
export const searchOf = <Plan>(
  suite: ThreadSuite<Plan>,
  reaches: Reaches,
  ...parts: readonly CasesOf<Plan>[]
): Search =>
  searchInParts(
    suite,
    parts.map((casesOf) => ({ casesOf, reaches })),
  )

/** Plans in the same list may have different moments to reach. */
export const searchInParts = <Plan>(
  suite: ThreadSuite<Plan>,
  parts: readonly Part<Plan>[],
): Search => {
  const all = notEmpty(parts)
  return {
    suite: suite.name,
    async tryAll({ mutant, seconds = Infinity, share = ALL } = {}) {
      const until = performance.now() + seconds * 1000
      const runner = await ThreadRunner.open(suite, mutant)
      try {
        return tryParts(runner, all, { until, share })
      } finally {
        runner.close()
      }
    },
  }
}
interface Tries {
  readonly until: number
  readonly share: Share
}
function tryParts<Plan>(
  runner: ThreadRunner<Plan>,
  parts: readonly Part<Plan>[],
  tries: Tries,
): OrdersReport {
  const missing: string[] = []
  let runs = 0
  for (const [i, { casesOf, reaches }] of parts.entries()) {
    const report = tryCases(runner, casesOf(runner), reaches, tries, runs)
    runs = report.runs
    missing.push(...report.missing.map((state) => `${state} in part ${i + 1}`))
    if (!report.isWhole) return { ...report, missing }
  }
  return { runs, isWhole: true, failure: undefined, missing }
}
/** `before` orders have run already. */
function tryCases<Plan>(
  runner: ThreadRunner<Plan>,
  cases: Iterable<Case<Plan>>,
  reaches: Reaches,
  { until, share: [part, parts] }: Tries,
  before: number,
): OrdersReport {
  const reached = new Set<string>()
  const missing = () => reaches.filter((state) => !reached.has(state))
  let runs = before
  let next = 0
  for (const one of cases) {
    if (next++ % parts !== part) continue
    if (performance.now() >= until)
      return { runs, isWhole: false, failure: undefined, missing: missing() }
    const report = runner.runCase(BigInt(++runs), one)
    for (const state of Object.keys(report.coverage.sometimes)) reached.add(state)
    if (report.violation) return { runs, isWhole: false, failure: report, missing: missing() }
  }
  return { runs, isWhole: true, failure: undefined, missing: missing() }
}
