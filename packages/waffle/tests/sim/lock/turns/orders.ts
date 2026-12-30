/**
 * A long write, and others who wait for the lock between two of its steps. One of them ends, is told to stop or stands still at
 * each access of theirs that others can notice, and after that somebody else goes on at each such access of anybody.
 */
import { Head } from "../../../../kernel/tables/store.ts"
import {
  type Case,
  Op,
  type Outcome,
  Policy,
  type Switch,
  type ThreadRunner,
  type ThreadSuite,
} from "../../engine.ts"
import type { Note } from "../../threads.ts"
import { namePair } from "../pair.ts"
import { LockOrders, type Script } from "../lock-orders.ts"
import { FROM_STOPPED } from "../properties.ts"
import { type Reaches, Scripted, type Search, searchOf } from "../scripted.ts"
import { AT } from "../tables.ts"
import { For, Seen } from "../watch.ts"
import { Looks } from "./looks.ts"
import { Call, pageOf, type TurnsPlan } from "./plan.ts"
import { Moment } from "./properties.ts"
import { lockTurns } from "./suite.ts"

const WRITER = 0
/** What becomes of somebody at one of their steps: an end, or so many milliseconds in which it stands still. */
const Fate = { ENDS: "ends", TOLD: "told to stop" } as const
type Fate = (typeof Fate)[keyof typeof Fate] | number
/** Pauses both shorter and longer than a sleep on the lock. */
const HELD_MS = [0.5, 5, 60] as const
const EVERY_FATE: readonly Fate[] = [Fate.ENDS, Fate.TOLD, ...HELD_MS]
interface Asked {
  readonly plan: TurnsPlan
  readonly who: number
  readonly fates: readonly Fate[]
  /** The page makes its calls at each step of the others. When `who` is somebody else, that one stands still too. */
  readonly isPage?: boolean
  readonly reaches: Reaches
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
const asks = (...calls: TurnsPlan["calls"]): Omit<Asked, "reaches"> => ({
  plan: planWith(1, 1, { steps: 4, calls }),
  who: 2,
  fates: HELD_MS,
  isPage: true,
})
const SOON = { what: Call.CHANGE, limitMs: 0.02 } as const
const GAVE_UP = [Moment.GAVE_UP_BESIDE] as const
const asked = {
  woken: {
    plan: planWith(1, 2),
    who: 1,
    fates: EVERY_FATE,
    reaches: [Moment.WOKEN_AND_GONE],
  },
  writer: { plan: planWith(1, 2), who: WRITER, fates: EVERY_FATE, reaches: [Moment.UNDONE] },
  "one-of-two": {
    plan: planWith(2, 1),
    who: WRITER,
    fates: EVERY_FATE,
    reaches: [Moment.UNDONE],
  },
  heir: {
    plan: planWith(2, 1),
    who: 2,
    fates: [Fate.ENDS, Fate.TOLD],
    reaches: [Moment.UNDONE],
  },
  "page-gives-up": { ...asks(SOON, { what: Call.CHANGE }), reaches: GAVE_UP },
  "page-gives-up-twice": {
    ...asks(SOON, { what: Call.POINTLESS }),
    reaches: GAVE_UP,
  },
  "page-throws": {
    ...asks({ what: Call.THROWS }, { what: Call.FILE }, { what: Call.CHANGE }),
    reaches: [Moment.THREW_BESIDE],
  },
  "page-looks": { ...asks({ what: Call.LOOKS }, SOON), reaches: GAVE_UP },
} as const satisfies Record<string, Asked>

/** Before this access somebody else can go on, or its actor can end. */
interface Point {
  readonly actor: number
  readonly own: number
}
const PLAIN: ReadonlySet<number> = new Set([Op.READ, Op.WRITE])
const isMark = (word: number): boolean => word >= Head.RETIRED && word < Head.DISK_HOLD
type Turns = Case<TurnsPlan>
const scriptOf = ({ schedule }: Turns): readonly Switch[] =>
  schedule.policy === Policy.SCRIPT ? schedule.switches : []
const withSwitch = (one: Turns, another: Switch): Turns => ({
  ...one,
  schedule: { policy: Policy.SCRIPT, first: WRITER, switches: scriptOf(one).concat([another]) },
})

/** The cases of one search. Each depends on what the ones before it have done. */
class Orders extends Scripted<TurnsPlan> {
  private readonly page: number
  private readonly actors: readonly number[]
  private start: readonly Switch[] = []
  private notes: readonly Note[] = []
  /** Until then nothing is tried. */
  private begins = 0
  constructor(
    runner: ThreadRunner<TurnsPlan>,
    suite: ThreadSuite<TurnsPlan>,
    private readonly search: Asked,
  ) {
    super(runner, suite, search.plan, WRITER)
    this.page = pageOf(search.plan)
    this.actors = Array.from({ length: this.page + 1 }, (_, actor) => actor)
  }
  protected override run(one: Turns): Outcome<TurnsPlan> {
    const outcome = super.run(one)
    this.notes = outcome.notes
    return outcome
  }
  /** The accesses of the last run that others can notice, or that can notice others, without those of a loop that sees nothing new. */
  private points(): readonly Point[] {
    const points: Point[] = []
    const last = new Map<number, string>()
    const looks = new Looks(this.page, this.notes)
    for (const access of this.accesses()) {
      const { actor, op, memory, address, value, step, own } = access
      const isRepeated = looks.isRepeated(access)
      const word = address - AT.base
      const isSeen =
        namePair(address) !== undefined ||
        isMark(word) ||
        (word === (Head.LOCK as number) && !PLAIN.has(op))
      if (!isSeen) continue
      const what = `${op} ${memory} ${address} ${value}`
      const isNew = last.get(actor) !== what
      last.set(actor, what)
      if (step > this.begins && isNew && !isRepeated) points.push({ actor, own })
    }
    return points
  }
  private pointsOf(whom: number): readonly Point[] {
    return this.points().filter(({ actor }) => actor === whom)
  }
  /** The step of its own at which an actor first does this to the lock. */
  private firstAt(whom: number, what: Op): number {
    for (const { actor, op, address, own } of this.accesses())
      if (actor === whom && op === (what as number) && address === AT.base + Head.LOCK) return own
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
    const { notes } = this.run(this.caseWith(this.start))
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
      // It decides which call of the page looks next, so all orders made from a run have the seed of that run.
      this.seed++
      const one = this.caseWith(this.start.concat([[actor, own, this.page]]))
      yield* this.andPageHeld(one)
      yield* this.andSomebodyElse(one)
    }
  }
  *all(): Generator<Turns> {
    this.open()
    if (this.search.isPage) return yield* this.whenPageAsks()
    yield* numbered(this.whenOneStops())
  }
  /** `who` ends or stands still at each step of its own. */
  private *whenOneStops(): Generator<Turns> {
    const { who, fates } = this.search
    this.run(this.caseWith(this.start))
    const steps = this.pointsOf(who)
    for (const fate of fates)
      for (const { own } of steps) yield* this.andSomebodyElse(this.withFate(fate, own))
  }
}

/** Another seed for each, for what they leave open. */
function* numbered(cases: Iterable<Turns>): Generator<Turns> {
  let seed = 0
  for (const one of cases) yield { ...one, seed: ++seed }
}
/** After a writer drops the lock, let the page retire it. The writer wins again
 * before the page terminates it. A waiter can take that lock before the writer
 * learns of its retirement. Random runs rarely put all three at these accesses. */
class LastTake extends LockOrders<TurnsPlan> {
  *handoff(): Generator<Turns> {
    const waiter = retire.writers
    const page = pageOf(retire)
    this.look([])
    const mark: Script = [[WRITER, this.givesBack(WRITER)!.own + 1, page]]
    this.look(mark)
    const again = mark.concat([[page, this.givesBack(page)!.own + 1, WRITER]])
    this.look(again)
    const won = this.takes(WRITER, this.givesBack(page)!.step)!
    for (const { own } of this.accessesOf(WRITER, won.step))
      yield this.caseWith(again.concat([[WRITER, own, waiter]]))
  }
}
const retire = planWith(1, 1, { end: { who: WRITER, isTold: true, afterMs: 0 } })
const competing = (suite: ThreadSuite<TurnsPlan>) =>
  Object.fromEntries(
    Object.entries<Asked>(asked).map(([name, one]) => [
      name,
      searchOf(suite, one.reaches, (runner) => new Orders(runner, suite, one).all()),
    ]),
  ) as Readonly<Record<keyof typeof asked, Search>>
export const turnSearchesOf = (suite: ThreadSuite<TurnsPlan>) => ({
  ...competing(suite),
  "retired-writer": searchOf(suite, [FROM_STOPPED], (runner) =>
    new LastTake(runner, suite, retire, WRITER).handoff(),
  ),
})
export const turnSearches = turnSearchesOf(lockTurns)
