/**
 * A long write, and others who wait for the lock between two of its steps. One of them ends, is told to stop or stands still at
 * each access of theirs that others can notice, and after that somebody else goes on at each such access of anybody.
 */
import { Head } from "../../../kernel/core.ts"
import { type Case, Op, Policy, type RunReport, type Switch, ThreadRunner } from "../../engine.ts"
import { AT } from "../tables.ts"
import { For, Seen } from "../watch.ts"
import { Call, pageOf, type TurnsPlan } from "./plan.ts"
import { Moment, TAKEN_BACK_EARLY } from "./properties.ts"
import { lockTurns } from "./suite.ts"

const WRITER = 0
/** What becomes of somebody at one of their steps: an end, or so many milliseconds in which it stands still. */
const Fate = { ENDS: "ends", TOLD: "told to stop" } as const
type Fate = (typeof Fate)[keyof typeof Fate] | number
/** Shorter than a writer waits, longer than that, and longer than a sleeper sleeps before it looks again. */
const HELD_MS = [0.5, 5, 60] as const
const EVERY_FATE: readonly Fate[] = [Fate.ENDS, Fate.TOLD, ...HELD_MS]
interface Search {
  readonly plan: TurnsPlan
  readonly who: number
  readonly fates: readonly Fate[]
  /** The page makes its calls at each step of the others. When `who` is somebody else, that one stands still too. */
  readonly isPage?: boolean
  /** What at least one run must have come to. */
  readonly reaches: readonly string[]
}
const planWith = (writers: number, waiters: number, more: Partial<TurnsPlan> = {}): TurnsPlan => ({
  isChecked: false,
  writers,
  waiters,
  steps: 3,
  times: 1,
  rests: 0,
  inside: 0,
  calls: [],
  rounds: 1,
  ...more,
})
/** The page is the last actor, after a writer and a waiter. */
const asks = (...calls: TurnsPlan["calls"]): Omit<Search, "reaches"> => ({
  plan: planWith(1, 1, { steps: 4, calls }),
  who: 2,
  fates: HELD_MS,
  isPage: true,
})
const SOON = { what: Call.CHANGE, limitMs: 0.02 } as const
const GAVE_UP = [Moment.GAVE_UP_BESIDE, Moment.GAVE_UP_MEANWHILE] as const
export const searches = {
  woken: {
    plan: planWith(1, 2),
    who: 1,
    fates: EVERY_FATE,
    reaches: [Moment.WOKEN_AND_GONE, Moment.RECOVERED_MEANWHILE],
  },
  writer: { plan: planWith(1, 2), who: WRITER, fates: EVERY_FATE, reaches: [Moment.GONE_ASIDE] },
  "one-of-two": {
    plan: planWith(2, 1),
    who: WRITER,
    fates: EVERY_FATE,
    reaches: [Moment.GONE_ASIDE],
  },
  heir: {
    plan: planWith(2, 1),
    who: 2,
    fates: [Fate.ENDS, Fate.TOLD],
    reaches: [Moment.RECOVERED_MEANWHILE],
  },
  // The page stays away, and one writer takes its mark back while the other one has just given the lock back.
  "mark-taken-back": {
    plan: planWith(2, 1, { times: 2, calls: [{ what: Call.CHANGE }] }),
    who: 1,
    fates: Array.from({ length: 31 }, (_, i) => 9.96 + i * 0.0025),
    isPage: true,
    reaches: [TAKEN_BACK_EARLY],
  },
  "page-gives-up": { ...asks(SOON, { what: Call.CHANGE }), reaches: GAVE_UP },
  "page-gives-up-twice": { ...asks(SOON, { what: Call.POINTLESS }), reaches: GAVE_UP },
  "page-throws": {
    ...asks({ what: Call.THROWS }, { what: Call.FILE }, { what: Call.CHANGE }),
    reaches: [],
  },
  "page-looks": { ...asks({ what: Call.LOOKS }, SOON), reaches: GAVE_UP },
} as const satisfies Record<string, Search>
export type SearchName = keyof typeof searches

/** Before this access somebody else can go on, or its actor can end. */
interface Point {
  readonly actor: number
  readonly own: number
}
const PLAIN: ReadonlySet<number> = new Set([Op.READ, Op.WRITE])
const SHARED: ReadonlySet<number> = new Set([Head.LOCK, Head.TURNS])
/** The memory with the two words that change together. */
const PAIR = 1
const isMark = (word: number): boolean => word >= Head.RETIRED && word < Head.DISK_HOLD
/** After its first `drop`, the steps in which `who` looks whether somebody had a turn. The first look belongs to the `drop`. */
const LOOKS = [2, 8, 14, 19] as const

type Turns = Case<TurnsPlan>
const scriptOf = ({ schedule }: Turns): readonly Switch[] =>
  schedule.policy === Policy.SCRIPT ? schedule.switches : []
const withSwitch = (one: Turns, another: Switch): Turns => ({
  ...one,
  schedule: { policy: Policy.SCRIPT, first: WRITER, switches: scriptOf(one).concat([another]) },
})

/** The cases of one search. Each depends on what the ones before it have done. */
class Orders {
  private readonly page: number
  private readonly actors: readonly number[]
  private start: readonly Switch[] = []
  /** Until then nothing is tried. */
  private begins = 0
  constructor(
    private readonly runner: ThreadRunner<TurnsPlan>,
    private readonly search: Search,
  ) {
    this.page = pageOf(search.plan)
    this.actors = Array.from({ length: this.page + 1 }, (_, actor) => actor)
  }
  private caseWith(
    switches: readonly Switch[],
    { plan = this.search.plan, ...more }: Partial<Turns> = {},
  ): Turns {
    return {
      seed: 1,
      plan,
      actors: this.actors.length,
      globals: lockTurns.globals!.valuesFor(plan),
      schedule: { policy: Policy.SCRIPT, first: WRITER, switches },
      deaths: [],
      pauses: [],
      limit: lockTurns.limit,
      ...more,
    }
  }
  private run(one: Turns): void {
    this.runner.lab.run(one, true)
  }

  /** The accesses of the last run that others can notice, or that can notice others, without those of a loop that sees nothing new. */
  private points(): readonly Point[] {
    const points: Point[] = []
    const last = new Map<number, string>()
    for (const { actor, op, memory, address, value, step, own } of this.runner.lab.accesses()) {
      const word = address - AT.base
      const isSeen = memory === PAIR || isMark(word) || (SHARED.has(word) && !PLAIN.has(op))
      if (!isSeen) continue
      const what = `${op} ${memory} ${address} ${value}`
      const isNew = last.get(actor) !== what
      last.set(actor, what)
      if (step > this.begins && isNew) points.push({ actor, own })
    }
    return points
  }
  private pointsOf(whom: number): readonly Point[] {
    return this.points().filter(({ actor }) => actor === whom)
  }
  /** The step of its own at which an actor first does this to the lock, or to another word. */
  private firstAt(whom: number, what: Op, word: Head = Head.LOCK): number {
    for (const { actor, op, address, own } of this.runner.lab.accesses())
      if (actor === whom && op === (what as number) && address === AT.base + word) return own
    throw new Error(`${Op[what]}: actor ${whom} never does it`)
  }
  /** The writer takes the lock, all other Workers fall asleep for it one after the other, and the writer goes on. */
  private open(): void {
    this.run(this.caseWith([]))
    let [last, at] = [WRITER, this.firstAt(WRITER, Op.CHANGE) + 1]
    for (let next = 1; next < this.page; next++) {
      this.start = this.start.concat([[last, at, next]])
      this.run(this.caseWith(this.start))
      // The sleep itself counts as a step too.
      ;[last, at] = [next, this.firstAt(next, Op.WAIT) + 1]
    }
    if (last !== WRITER) this.start = this.start.concat([[last, at, WRITER]])
    const { notes } = this.runner.lab.run(this.caseWith(this.start), true)
    const slept = new Map<number, number>()
    for (const { kind, actor, a, step } of notes)
      if (kind === (Seen.SLEEPS as number) && a === (For.LOCK as number) && !slept.has(actor))
        slept.set(actor, step)
    this.begins = Math.max(...slept.values())
  }

  /** What happens to `who` before its step `own`. */
  private withFate(fate: Fate, own: number): Turns {
    const { plan, who } = this.search
    if (fate === Fate.ENDS)
      return this.caseWith(this.start, { plan: { ...plan, lost: who }, deaths: [[who, own]] })
    if (fate !== Fate.TOLD) return this.caseWith(this.start, { pauses: [[who, own, fate]] })
    const told = { ...plan, end: { who, isTold: true, afterMs: 0 } }
    return this.caseWith(this.start.concat([[who, own, this.page]]), { plan: told })
  }
  /** The same once more for each point at which somebody else can go on. */
  private *andSomebodyElse(one: Turns): Generator<Turns> {
    yield one
    this.run(one)
    for (const { actor, own } of this.points())
      for (const other of this.actors)
        if (other !== actor) yield withSwitch(one, [actor, own, other])
  }
  /** The page stands still at each step of its own. */
  private *andPageHeld(one: Turns): Generator<Turns> {
    this.run(one)
    for (const { own } of this.pointsOf(this.page))
      for (const ms of HELD_MS) yield { ...one, pauses: [[this.page, own, ms]] }
  }
  /** The page makes its calls at each step of the others. */
  private *whenPageAsks(): Generator<Turns> {
    this.run(this.caseWith(this.start))
    for (const { actor, own } of this.points().filter((point) => point.actor !== this.page)) {
      const one = this.caseWith(this.start.concat([[actor, own, this.page]]))
      yield* this.andPageHeld(one)
      yield* this.andSomebodyElse(one)
    }
  }
  /**
   * The page asks at once and stands still for long. The first writer waits for it, and `who` keeps the lock until that is
   * nearly over. While `who` looks for a turn, the first writer has waited long enough and goes on.
   */
  private *whenPageStaysAway(): Generator<Turns> {
    const { who } = this.search
    this.run(this.caseWith(this.start))
    const asked = this.start.concat([[WRITER, this.pointsOf(WRITER)[0]!.own, this.page]])
    this.run(this.caseWith(asked))
    const marks = this.firstAt(this.page, Op.CHANGE, Head.TURNS)
    for (const { own } of this.pointsOf(this.page).filter((point) => point.own > marks)) {
      const away = [this.page, own, Math.max(...HELD_MS)] as const
      this.run(this.caseWith(asked, { pauses: [away] }))
      const looks = Array.from(this.runner.lab.accesses()).filter(
        ({ actor, op, address }) =>
          actor === who && op === (Op.LOAD as number) && address === AT.base + Head.TURNS,
      )
      const inside = this.pointsOf(who).filter((point) => point.own < looks[0]!.own)
      const scripts = LOOKS.map((look) => asked.concat([[who, looks[look]!.own, WRITER]]))
      for (const script of scripts) yield* this.heldInside(script, away, inside)
    }
  }
  private *heldInside(
    script: readonly Switch[],
    away: Turns["pauses"][number],
    inside: readonly Point[],
  ): Generator<Turns> {
    const { who, fates } = this.search
    const times = fates.filter((fate) => typeof fate === "number")
    for (const { own } of inside)
      for (const ms of times) yield this.caseWith(script, { pauses: [away, [who, own, ms]] })
  }

  *all(): Generator<Turns> {
    const { isPage = false, who, fates } = this.search
    this.open()
    if (isPage) return yield* who === this.page ? this.whenPageAsks() : this.whenPageStaysAway()
    this.run(this.caseWith(this.start))
    const steps = this.pointsOf(who)
    for (const fate of fates)
      for (const { own } of steps) yield* this.andSomebodyElse(this.withFate(fate, own))
  }
}

export interface OrdersReport {
  readonly runs: number
  /** False when the time was over before the end of the list. */
  readonly isWhole: boolean
  /** The first run that went wrong ends the search. */
  readonly failure: RunReport | undefined
  /** What no run has come to although the search is made for it. Only the whole list can say that. */
  readonly missing: readonly string[]
}
/** Every order of one search, or as many as there is time for. */
export async function tryOrders(
  name: SearchName,
  { mutant, seconds = Infinity }: OrdersOptions = {},
): Promise<OrdersReport> {
  const runner = await ThreadRunner.open(lockTurns, mutant)
  try {
    return tryAll(runner, searches[name], performance.now() + seconds * 1000)
  } finally {
    runner.close()
  }
}
function tryAll(runner: ThreadRunner<TurnsPlan>, search: Search, until: number): OrdersReport {
  const reached = new Set<string>()
  const missing = () => search.reaches.filter((state) => !reached.has(state))
  let runs = 0
  for (const one of new Orders(runner, search).all()) {
    if (performance.now() >= until)
      return { runs, isWhole: false, failure: undefined, missing: missing() }
    const seed = ++runs
    const report = runner.runCase(BigInt(seed), { ...one, seed })
    for (const state of Object.keys(report.coverage.sometimes)) reached.add(state)
    if (report.violation) return { runs, isWhole: false, failure: report, missing: missing() }
  }
  return { runs, isWhole: true, failure: undefined, missing: missing() }
}
export interface OrdersOptions {
  readonly mutant?: string | undefined
  readonly seconds?: number
}
