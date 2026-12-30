import { parseArgs } from "node:util"
import { APART } from "../../../store/disk/flushes.ts"
import { type RunReport, type Subject, Verdict } from "../engine.ts"
import { AS_PROGRAM, Outcome, outcomeOf, parseSeconds, TimeLimit } from "../outcome.ts"
import { refusedAndTorn, type RefusedAndTorn, tornTwice, type TornVisit } from "./cases.ts"
import { type DiskWith, nameOfCode } from "./defects.ts"
import { FaultKind } from "./device.ts"
import { runInput, showTrace, turnsOf, type TurnNote } from "./trace.ts"

/**
 * Two visits of the same tab or of two, each with a torn root record, in every combination. Or with `--refused` two
 * visits of one tab where some writes are refused, and from some root record on all of them are torn:
 * `disk/torn-pairs.ts` and `rust/torn-pairs.ts` are the programs, one for each core:
 * `bun torn-pairs.ts [--refused] [--with DEFECT,…] [--part I/N] [--seconds S] [--all] [--show PLAN]`. It ends at the
 * first one that is wrong, or with `--all` at the end.
 *
 * After trouble a visit writes more root records than without. So nothing here says how many there are: each beginning is
 * tried with the next trouble one record later, until that record never comes. When the time is over, the beginnings that
 * have run are spread evenly over all of them.
 */
function optionsIn(args: readonly string[]) {
  return parseArgs({
    args: args.slice(),
    options: {
      refused: { type: "boolean", default: false },
      with: { type: "string" },
      part: { type: "string", default: "0/1" },
      seconds: { type: "string", default: "Infinity" },
      all: { type: "boolean", default: false },
      show: { type: "string" },
    },
  }).values
}
type Options = ReturnType<typeof optionsIn>
/** Before the mark, inside it, and after it. */
const LENGTHS = [20, 41, 64] as const
const FOREVER = 1_000
/** With one save the newest record is not safe yet, and after the others both are. */
const FIRST_SAVES = [1, APART + 1] as const
/** How the first visit's record is torn, and how the second one's. */
const FIRST_TEARS = LENGTHS.flatMap((bytes) => [1, 2].map((times) => ({ bytes, times }))).flatMap(
  (tear) => [FaultKind.TORN, FaultKind.TORN_ENDED].map((kind) => ({ ...tear, kind })),
)
const SECOND_TEARS = LENGTHS.flatMap((bytes) =>
  [1, FOREVER].map((times) => ({ bytes, times, kind: FaultKind.TORN })),
)

const range = (count: number): number[] => Array.from({ length: count }, (_, i) => i)
type Visit = Pick<TornVisit, "tab" | "saves">
/** The tab of the first save, or another one. Then that one comes back, or a new one opens the volume. */
const shapes = FIRST_SAVES.flatMap((firstSaves) => [0, 1].map((tab) => ({ firstSaves, tab })))
  .flatMap((shape) => [1, 2, 3].map((saves) => ({ ...shape, one: { tab: shape.tab, saves } })))
  .flatMap((shape) => [shape.tab, shape.tab + 1].map((next) => ({ ...shape, next })))
  .flatMap((shape) => [1, 2].map((saves) => ({ ...shape, two: { tab: shape.next, saves } })))
const whole = (visit: Visit): TornVisit => ({
  ...visit,
  root: FOREVER,
  times: 0,
  bytes: 0,
  kind: FaultKind.TORN,
})

interface Pair {
  readonly firstSaves: number
  readonly visits: readonly TornVisit[]
}
type Plan = Pair | RefusedAndTorn
const inputOf = (plan: Plan) =>
  "visits" in plan ? tornTwice(plan.firstSaves, plan.visits) : refusedAndTorn(plan)

/** The turns of a run. Before the two visits, the first tab saves. */
type Turns = readonly TurnNote[]
const [FIRST, SECOND] = [1, 2] as const
/** Without a note the run has ended before that visit did, and that is a finding. */
const hasCome = (turns: Turns, visit: number, root: number): boolean =>
  (turns[visit]?.roots ?? 0) > root

/** All that begins with the same trouble. Each plan depends on how the one before it went. */
type Plans = Generator<Plan, void, Turns>
function* pairsAfter(firstSaves: number, torn: TornVisit, two: Visit): Plans {
  for (let root = 0; ; root++)
    for (const tear of SECOND_TEARS) {
      const turns = yield { firstSaves, visits: [torn, { ...two, ...tear, root }] }
      if (!hasCome(turns, SECOND, root)) return
    }
}
function* refusalsAfter(refused: RefusedAndTorn): Plans {
  for (let root = 0; ; root++)
    for (let again = 0; ; again++) {
      const turns = yield { ...refused, root, again }
      if (!hasCome(turns, FIRST, root)) return
      if (!hasCome(turns, SECOND, again)) break
    }
}

/** What has run, and which plans went wrong in the same way. */
class Findings {
  private readonly plans = new Map<string, { readonly replay: string; count: number }>()
  private runs = 0
  /** So many of them had a trouble that never came. */
  private unused = 0
  constructor(private readonly options: Options) {}

  /** It ends here, or with `--all` at the end. */
  get isOver(): boolean {
    return this.plans.size > 0 && !this.options.all
  }
  get isGood(): boolean {
    return this.runs > 0 && this.plans.size === 0
  }

  /** A run that goes wrong says nothing about how much a visit writes, also when it has notes. */
  counted(plan: Plan, report: RunReport): TurnNote | undefined {
    const note = turnsOf(report)[FIRST]
    if (report.verdict === Verdict.PASSED && note) return note
    const what = report.verdict === Verdict.PASSED ? "a visit never ended" : whatIsWrong(report)
    this.wrong(`the run that counts what a visit writes, ${what}`, plan)
    return undefined
  }
  add(plan: Plan, report: RunReport): Turns {
    const turns = turnsOf(report)
    this.runs += 1
    if (turns.some(({ missed }) => missed > 0)) this.unused += 1
    if (report.verdict !== Verdict.PASSED) this.wrong(whatIsWrong(report), plan, this.options.with)
    return turns
  }
  private wrong(what: string, plan: Plan, planted?: string): void {
    const mode = this.options.refused ? "--refused " : ""
    const code = planted === undefined ? "" : `--with ${planted} `
    const replay = `bun ${Bun.main} ${mode}${code}--show '${JSON.stringify(plan)}'`
    const found = this.plans.get(what) ?? { replay, count: 0 }
    found.count += 1
    this.plans.set(what, found)
  }

  print(say: (line: string) => void): void {
    for (const [what, { replay, count }] of this.plans) {
      say(`  ${count} times: ${what}`)
      say(`    line by line: ${replay}`)
    }
    const code = nameOfCode(this.options.with)
    say(`  ${code}: ${this.runs} runs, in ${this.unused} of them something never came`)
  }
}
const whatIsWrong = ({ verdict, violation }: RunReport): string =>
  violation
    ? `${violation.property}: ${violation.cause}: ${violation.detail.split("\n")[0]}`
    : verdict

/** On one core. Until its first trouble, a visit writes the same as without any, and `healthy` has none. */
class Beginnings {
  constructor(
    private readonly healthy: Subject,
    private readonly findings: Findings,
  ) {}
  /** What the first of the two visits writes. */
  private async visitIn(plan: Plan): Promise<TurnNote | undefined> {
    return this.findings.counted(plan, await runInput(this.healthy, inputOf(plan)))
  }
  private async pairsOf({ firstSaves, one, two }: (typeof shapes)[number]): Promise<Plans[]> {
    const visit = await this.visitIn({ firstSaves, visits: [whole(one), whole(two)] })
    return range(visit?.roots ?? 0)
      .flatMap((root) => FIRST_TEARS.map((tear) => ({ ...one, ...tear, root })))
      .map((torn) => pairsAfter(firstSaves, torn, two))
  }
  private async refusalsOf(saves: number, hasTrees: boolean): Promise<Plans[]> {
    const undisturbed = { saves, hasTrees, nth: FOREVER, times: 0, root: FOREVER, again: FOREVER }
    const visit = await this.visitIn(undisturbed)
    return range(visit?.writes ?? 0)
      .flatMap((nth) => [1, 4].map((times) => ({ ...undisturbed, nth, times })))
      .map(refusalsAfter)
  }
  async pairs(): Promise<readonly Plans[]> {
    const parts: Plans[][] = []
    for (const shape of shapes) parts.push(await this.pairsOf(shape))
    return parts.flat()
  }
  async refusals(): Promise<readonly Plans[]> {
    const parts: Plans[][] = []
    for (const saves of [1, 2, 3, 5]) {
      parts.push(await this.refusalsOf(saves, false), await this.refusalsOf(saves, true))
    }
    return parts.flat()
  }
}

/** Has no factor in common with the number of beginnings, so steps of this length reach each of them once. */
const STRIDE = 10_007

class TornPairs {
  constructor(
    private readonly subject: Subject,
    private readonly findings: Findings,
    private readonly limit: TimeLimit,
  ) {}
  /** Go through all of one beginning. True when none of its plans is left. */
  private async follow(plans: Plans): Promise<boolean> {
    let turns: Turns = []
    for (;;) {
      // This comes first: when the time was over during the last plan, nothing is left out.
      const { done, value } = plans.next(turns)
      if (done) return true
      if (this.limit.isOver || this.findings.isOver) return false
      turns = this.findings.add(value, await runInput(this.subject, inputOf(value)))
    }
  }
  /** How many of them it has gone through. */
  async all(share: readonly Plans[]): Promise<number> {
    let done = 0
    for (const plans of share) {
      if (!(await this.follow(plans))) break
      done += 1
    }
    return done
  }
}

export async function runTornPairs(
  diskWith: DiskWith,
  { args, clock, say } = AS_PROGRAM,
): Promise<Outcome> {
  const options = optionsIn(args)
  const seconds = parseSeconds(options.seconds)
  const healthy = await diskWith()
  const subject = await diskWith(options.with)
  if (options.show !== undefined) {
    const plan = JSON.parse(options.show) as Plan
    say(JSON.stringify(inputOf(plan)))
    showTrace(await runInput(subject, inputOf(plan)))
    return Outcome.COMPLETE
  }
  const [part = 0, parts = 1] = options.part.split("/").map(Number)
  const findings = new Findings(options)
  const beginnings = new Beginnings(healthy, findings)
  const begun = await (options.refused ? beginnings.refusals() : beginnings.pairs())
  const share = begun
    .map((_, nth) => begun[(nth * STRIDE) % begun.length]!)
    .filter((_, nth) => nth % parts === part)
  const limit = new TimeLimit(seconds, clock)
  const done = await new TornPairs(subject, findings, limit).all(share)
  findings.print(say)
  if (done === share.length) say(`  went through all ${done} beginnings`)
  else say(`  ${limit.isOver ? "cut off" : "ended"} after ${done} of ${share.length} beginnings`)
  return findings.isGood ? outcomeOf(done === share.length, seconds) : Outcome.FAILED
}
