import { parseArgs } from "node:util"
import { APART } from "../../../store/disk/flushes.ts"
import { type RunReport, type Subject, Verdict } from "../engine.ts"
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
const { values } = parseArgs({
  options: {
    refused: { type: "boolean", default: false },
    with: { type: "string" },
    part: { type: "string", default: "0/1" },
    seconds: { type: "string", default: "Infinity" },
    all: { type: "boolean", default: false },
    show: { type: "string" },
  },
})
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

/** On one core. Until its first trouble, a visit writes the same as without any, and `healthy` has none. */
class Beginnings {
  constructor(private readonly healthy: Subject) {}
  private async turnsIn(plan: Plan): Promise<Turns> {
    return turnsOf(await runInput(this.healthy, inputOf(plan)))
  }
  private async pairsOf({ firstSaves, one, two }: (typeof shapes)[number]): Promise<Plans[]> {
    const turns = await this.turnsIn({ firstSaves, visits: [whole(one), whole(two)] })
    return range(turns[FIRST]!.roots)
      .flatMap((root) => FIRST_TEARS.map((tear) => ({ ...one, ...tear, root })))
      .map((torn) => pairsAfter(firstSaves, torn, two))
  }
  private async refusalsOf(saves: number, hasTrees: boolean): Promise<Plans[]> {
    const undisturbed = { saves, hasTrees, nth: FOREVER, times: 0, root: FOREVER, again: FOREVER }
    const turns = await this.turnsIn(undisturbed)
    return range(turns[FIRST]!.writes)
      .flatMap((nth) => [1, 4].map((times) => ({ ...undisturbed, nth, times })))
      .map(refusalsAfter)
  }
  async all(): Promise<readonly Plans[]> {
    const parts: Plans[][] = []
    if (values.refused) {
      for (const saves of [1, 2, 3, 5]) {
        parts.push(await this.refusalsOf(saves, false), await this.refusalsOf(saves, true))
      }
    } else {
      for (const shape of shapes) parts.push(await this.pairsOf(shape))
    }
    return parts.flat()
  }
}

const code = nameOfCode(values.with)

/** What has run, and which plans went wrong in the same way. */
class Findings {
  private readonly plans = new Map<string, Plan[]>()
  private runs = 0
  /** So many of them had a trouble that never came. */
  private unused = 0
  private readonly end = performance.now() + Number(values.seconds) * 1000
  constructor(private readonly subject: Subject) {}

  get isOver(): boolean {
    return performance.now() > this.end || (this.plans.size > 0 && !values.all)
  }
  get isGood(): boolean {
    return this.runs > 0 && this.plans.size === 0
  }

  /** Go through all of one beginning. */
  async follow(plans: Plans): Promise<void> {
    let turns: Turns = []
    while (!this.isOver) {
      const { done, value } = plans.next(turns)
      if (done) return
      turns = this.add(value, await runInput(this.subject, inputOf(value)))
    }
  }
  private add(plan: Plan, report: RunReport): Turns {
    const { verdict, violation } = report
    const turns = turnsOf(report)
    this.runs += 1
    if (turns.some(({ missed }) => missed > 0)) this.unused += 1
    if (verdict === Verdict.PASSED) return turns
    const what = violation
      ? `${violation.property}: ${violation.cause}: ${violation.detail.split("\n")[0]}`
      : verdict
    this.plans.set(what, (this.plans.get(what) ?? []).concat(plan))
    return turns
  }

  print(): void {
    const mode = values.refused ? "--refused " : ""
    for (const [what, [first, ...others]] of this.plans) {
      console.log(`  ${others.length + 1} times: ${what}`)
      console.log(`    line by line: bun ${Bun.main} ${mode}--show '${JSON.stringify(first)}'`)
    }
    console.log(`  ${code}: ${this.runs} runs, in ${this.unused} of them something never came`)
  }
}

/** Has no factor in common with the number of beginnings, so steps of this length reach each of them once. */
const STRIDE = 10_007

/** True when it has looked, and nothing was wrong. */
async function all(healthy: Subject, subject: Subject): Promise<boolean> {
  const [part = 0, parts = 1] = values.part.split("/").map(Number)
  const begun = await new Beginnings(healthy).all()
  const findings = new Findings(subject)
  let nth = part
  for (; nth < begun.length && !findings.isOver; nth += parts)
    await findings.follow(begun[(nth * STRIDE) % begun.length]!)
  findings.print()
  return findings.isGood
}

export async function runTornPairs(diskWith: DiskWith): Promise<void> {
  const subject = await diskWith(values.with)
  if (values.show) {
    const plan = JSON.parse(values.show) as Plan
    console.log(JSON.stringify(inputOf(plan)))
    return showTrace(await runInput(subject, inputOf(plan)))
  }
  if (!(await all(await diskWith(), subject))) process.exitCode = 1
}
