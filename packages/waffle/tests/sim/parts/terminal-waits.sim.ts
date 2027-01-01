/** When a reader is late for its keys, without a core. `rust/cleanup.sim.ts` has the runs with one. */
import { expect, test } from "bun:test"
import { P, Signal } from "../../../kernel/tables/layout.ts"
import { IS_RETIRED } from "../../../kernel/tables/store.ts"
import { PropertyLedger } from "../engine.ts"
import { Seen } from "../lock/watch.ts"
import { Happened } from "../threads.ts"
import { Called } from "./calls.ts"
import { rowOf, wakeWordOf } from "./tables.ts"
import { SOON } from "./terminal/idle.ts"
import { News } from "./terminal/news.ts"
import { actorFor, FIRST_PROGRAM, N, PAGE, Saw } from "./terminal/plan.ts"
import { TerminalProperty } from "./terminal/properties.ts"
import { slotOf } from "./terminal/tables.ts"

const LATE = 2 * SOON
const [OTHER, PROGRAM] = [actorFor(1), actorFor(0)] as const
const BIT = 1 << slotOf(0)
const OWN_WORD = wakeWordOf({ worker: PROGRAM - FIRST_PROGRAM })
const ITS_PROCESS = rowOf(slotOf(0)) + P.Wake
/** What happens to a reader that sleeps on its list from the beginning. */
class Told {
  private readonly rules = new PropertyLedger()
  private readonly news = new News(this.rules, 0)
  /** Accesses, each of which takes a microsecond, and the time in which nobody makes any. */
  step = 0
  private idle = 0
  constructor() {
    this.note(PROGRAM, Saw.WAITING, 0, BIT)
    this.news.waits(false, this)
    this.note(PROGRAM, Called.SLEEPS, OWN_WORD)
  }
  note(actor: number, kind: number, a = 0, b = 0): this {
    const { step, idle } = this
    this.news.add({ actor, kind, a, b, d: 0, step, at: step + idle })
    return this
  }
  passes(time: number): this {
    this.idle += time
    return this
  }
  works(steps: number): this {
    this.step += steps
    return this
  }
  held(who: number, time: number): this {
    return this.note(who, Happened.HELD, time).passes(time).note(who, Happened.RESUMED)
  }
  keysBy(actor: number): this {
    this.news.comes(actor)
    return this
  }
  dropped(actor: number): this {
    this.news.forgets({ actor, step: this.step })
    return this
  }
  stopped(): this {
    this.news.endsWait({ step: this.step })
    return this
  }
  unlockedBy(actor: number): this {
    this.news.unlocks(actor)
    return this
  }
  continuedBy(actor: number): this {
    this.news.continues(actor)
    return this
  }
  /** It has looked in a try that had begun long before, and found nothing. */
  looks(): this {
    this.note(PROGRAM, Seen.LOCK).news.waits(false, this)
    return this
  }
  /** Keys come, and whoever has them takes the reader off its list and gives the lock back. */
  tellsNext(actor: number): this {
    return this.keysBy(actor).note(actor, Saw.WAITING, BIT, 0).unlockedBy(actor)
  }
  wakes(actor: number): this {
    return this.note(actor, Called.CHANGED, OWN_WORD).note(actor, Saw.WOKEN, OWN_WORD)
  }
  /** Whether the rule complains when the reader looks now. */
  get isLate(): boolean {
    this.note(PROGRAM, N.READS)
    this.news.tries({ actor: PROGRAM, kind: N.READS, a: 0, b: 0, d: 0, step: 0, at: 0 }, false)
    return this.hasComplained
  }
  get hasComplained(): boolean {
    return this.rules.violation?.property === TerminalProperty.GOES_ON
  }
}
const told = (): Told => new Told()

test("the time of whoever has to tell the reader does not count, and that of others does", () => {
  // These keys are thrown away before the lock is given back.
  const dropped = () => told().keysBy(OTHER).dropped(OTHER).unlockedBy(OTHER).keysBy(PAGE)
  expect(dropped().held(PAGE, LATE).wakes(PAGE).isLate).toBe(false)
  expect(dropped().held(OTHER, LATE).wakes(PAGE).isLate).toBe(true)
})

test("a reader that waits for the lock is not late, and one that sleeps is", () => {
  const sleeps = (kind: number) => told().note(PROGRAM, kind).keysBy(PAGE).passes(LATE)
  expect(sleeps(Seen.SLEEPS).isLate).toBe(false)
  expect(sleeps(Called.SLEEPS).isLate).toBe(true)
})

test("a reader that nobody has told of a free lock still waits for it, and one that was not told of keys is late", () => {
  const missed = (kind: number) =>
    told().keysBy(PAGE).note(PROGRAM, kind).note(PROGRAM, Happened.MISSED).passes(LATE)
  expect(missed(Seen.SLEEPS).isLate).toBe(false)
  expect(missed(Called.SLEEPS).isLate).toBe(true)
})

test("keys that somebody leaves without a word stay late, whoever has to tell the reader after that", () => {
  const left = (time: number) =>
    told().keysBy(PAGE).unlockedBy(PAGE).held(OTHER, time).tellsNext(PAGE)
  expect(left(LATE).wakes(PAGE).isLate).toBe(true)
  expect(left(LATE).held(PAGE, LATE).wakes(PAGE).isLate).toBe(true)
  expect(left(SOON).held(PAGE, LATE).wakes(PAGE).isLate).toBe(false)
})

test("a reader that was told is late when it sleeps on, for whichever word", () => {
  const asleepFor = (word: number) =>
    told().note(PROGRAM, Called.SLEEPS, word).tellsNext(PAGE).wakes(PAGE).held(PAGE, LATE)
  expect(asleepFor(OWN_WORD).isLate).toBe(true)
  expect(asleepFor(OWN_WORD + 1).isLate).toBe(true)
})

test("a pause of whoever has to tell the reader counts when that call tells it nothing", () => {
  const held = () => told().tellsNext(PAGE).held(PAGE, LATE)
  expect(held().wakes(PAGE).isLate).toBe(false)
  // It may still do so.
  expect(held().isLate).toBe(false)
  expect(held().note(PAGE, N.TYPES).isLate).toBe(true)
  const between = told().tellsNext(PAGE).note(PAGE, Called.CHANGED, OWN_WORD).held(PAGE, LATE)
  expect(between.note(PAGE, Saw.WOKEN, OWN_WORD).isLate).toBe(false)
})

test("a reader that somebody else brings back while its waker is held up is judged when that call is over", () => {
  const looks = () => {
    const held = told()
      .tellsNext(PAGE)
      .note(PAGE, Happened.HELD, 2 * LATE)
      .passes(LATE)
    expect(held.isLate).toBe(false)
    return held.passes(LATE).note(PAGE, Happened.RESUMED)
  }
  expect(looks().wakes(PAGE).note(PAGE, N.TYPES).hasComplained).toBe(false)
  expect(looks().note(PAGE, N.TYPES).hasComplained).toBe(true)
  expect(looks().note(PAGE, Called.SLEEPS).hasComplained).toBe(true)
  expect(looks().note(PAGE, Happened.DIED).note(PAGE, N.TYPES).hasComplained).toBe(false)
})

test("a delay is judged when the wait ends in another way, or the keys are thrown away", () => {
  const ways: readonly ((one: Told) => Told)[] = [
    (one) => one.stopped(),
    (one) => one.dropped(OTHER),
    (one) => one.dropped(PAGE),
    (one) => one.note(PROGRAM, N.DONE),
    (one) => one.note(PROGRAM, N.KILLED),
    (one) => one.note(PROGRAM, Happened.DIED),
    (one) => one.note(PAGE, Seen.MARK, PROGRAM - FIRST_PROGRAM + 1, IS_RETIRED),
  ]
  for (const over of ways) {
    const after = (time: number) =>
      over(told().keysBy(PAGE).unlockedBy(PAGE).passes(time).note(OTHER, Seen.LOCK))
    expect(after(LATE).hasComplained).toBe(true)
    // What comes after that is no delay.
    expect(after(SOON).passes(LATE).hasComplained).toBe(false)
    expect(after(SOON).passes(LATE).isLate).toBe(false)
  }
})

test("a reader sleeps on when somebody is stopping it, also before that counts", () => {
  const stops = (before: number) =>
    told()
      .keysBy(PAGE)
      .unlockedBy(PAGE)
      .passes(before)
      .note(OTHER, Saw.STOPPED, slotOf(0), Signal.STOP)
      .held(OTHER, LATE)
  expect(stops(0).stopped().hasComplained).toBe(false)
  expect(stops(LATE).stopped().hasComplained).toBe(true)
  // That one has ended before, and it was undone.
  const undone = stops(0).note(PAGE, Saw.STOPPED, slotOf(0), 0)
  expect(undone.passes(LATE).isLate).toBe(true)
})

test("a pause of the waker stays open when the wait ends in another way", () => {
  const paused = () =>
    told().tellsNext(PAGE).note(PAGE, Happened.HELD, LATE).passes(LATE).note(OTHER, Seen.LOCK)
  for (const over of [(one: Told) => one.stopped(), (one: Told) => one.dropped(OTHER)]) {
    const goesOn = () => over(paused()).note(PAGE, Happened.RESUMED)
    expect(goesOn().hasComplained).toBe(false)
    expect(goesOn().wakes(PAGE).note(PAGE, N.TYPES).hasComplained).toBe(false)
    expect(goesOn().note(PAGE, N.TYPES).hasComplained).toBe(true)
  }
  // Whoever has thrown the keys away itself has nothing to tell.
  expect(paused().dropped(PAGE).note(PAGE, N.TYPES).hasComplained).toBe(false)
})

test("whoever wakes a reader that is gone by then begins with that, or has left it out", () => {
  const paused = (before: (one: Told) => Told) =>
    before(told().tellsNext(PAGE)).note(PAGE, Happened.HELD, LATE).passes(LATE)
  const calls = (one: Told): Told => one.note(PAGE, Called.CHANGED, ITS_PROCESS)
  const nothing = (one: Told): Told => one
  const ends = (before: (one: Told) => Told, after: (one: Told) => Told) =>
    after(paused(before).note(PROGRAM, N.KILLED).note(PAGE, Happened.RESUMED)).note(PAGE, N.TYPES)
  expect(ends(nothing, nothing).hasComplained).toBe(true)
  expect(ends(nothing, calls).hasComplained).toBe(false)
  expect(ends(calls, nothing).hasComplained).toBe(false)
  // As long as it is there, that is not enough.
  expect(calls(paused(nothing)).note(PAGE, Happened.RESUMED).note(PAGE, N.TYPES).isLate).toBe(true)
  // That was for something else, before it was taken off the list.
  const before = calls(told()).tellsNext(PAGE).note(PAGE, Happened.HELD, LATE).passes(LATE)
  const gone = before.note(PROGRAM, N.KILLED).note(PAGE, Happened.RESUMED)
  expect(gone.note(PAGE, N.TYPES).hasComplained).toBe(true)
})

test("whoever has left out a wake with its last call is judged once time passes, and not excused by its end", () => {
  const ended = () =>
    told()
      .stopped()
      .continuedBy(OTHER)
      .note(OTHER, Happened.HELD, LATE)
      .passes(LATE)
      .note(PROGRAM, N.KILLED)
  const goesOn = () => ended().note(OTHER, Happened.RESUMED)
  expect(goesOn().passes(1).note(OTHER, Happened.DIED).hasComplained).toBe(true)
  // Its call had come back, so its end is no excuse, also without any time in between.
  const returned = () => goesOn().works(SOON).note(OTHER, N.RETURNED)
  expect(returned().works(SOON).note(OTHER, Happened.DIED).hasComplained).toBe(true)
  const woken = goesOn().note(OTHER, Called.CHANGED, ITS_PROCESS).note(OTHER, N.RETURNED)
  expect(woken.note(OTHER, Happened.DIED).hasComplained).toBe(false)
  // It has ended in that call, or while it was held up.
  expect(goesOn().note(OTHER, Happened.DIED).passes(1).note(PAGE, N.TYPES).hasComplained).toBe(
    false,
  )
  expect(ended().passes(1).note(OTHER, Happened.DIED).hasComplained).toBe(false)
  const wakes = goesOn().note(OTHER, Called.CHANGED, ITS_PROCESS)
  expect(wakes.passes(1).note(OTHER, Happened.DIED).hasComplained).toBe(false)
})

test("the page makes up for a wake only when its waker has ended before its call came back", () => {
  const ends = (one: Told) =>
    one
      .note(OTHER, Happened.DIED)
      .passes(LATE)
      .note(PAGE, N.BURIED, OTHER - FIRST_PROGRAM)
  expect(ends(told().tellsNext(OTHER)).isLate).toBe(false)
  expect(ends(told().tellsNext(OTHER).note(OTHER, N.RETURNED)).isLate).toBe(true)
})

test("a reader that goes on after a stop looks at once, whatever there is", () => {
  const goesOn = () => told().stopped().continuedBy(OTHER)
  expect(goesOn().passes(LATE).isLate).toBe(true)
  expect(goesOn().unlockedBy(OTHER).held(OTHER, LATE).wakes(OTHER).isLate).toBe(false)
  expect(goesOn().unlockedBy(OTHER).held(OTHER, LATE).note(OTHER, N.SENDS).isLate).toBe(true)
  // Keys that come or go meanwhile change nothing, and neither does whoever brings them.
  const keys = (one: Told) => one.tellsNext(PAGE).passes(LATE)
  expect(keys(goesOn()).dropped(PAGE).isLate).toBe(true)
  const held = () => goesOn().note(OTHER, Happened.HELD, LATE)
  expect(keys(held()).wakes(PAGE).isLate).toBe(false)
  // Its try had begun before, and it waits for keys then.
  expect(goesOn().looks().passes(LATE).isLate).toBe(false)
  expect(goesOn().passes(LATE).looks().hasComplained).toBe(true)
  expect(goesOn().stopped().passes(LATE).isLate).toBe(false)
})

test("only a pause in that call excuses whoever has to tell the reader", () => {
  const again = (kind: number) =>
    told().tellsNext(PAGE).note(PAGE, kind).held(PAGE, LATE).wakes(PAGE).isLate
  // It serves what others have noted, and wakes the reader after that.
  expect(again(Seen.LOCK)).toBe(false)
  expect(again(N.RESIZES)).toBe(true)
  expect(again(Called.SLEEPS)).toBe(true)
  // Nobody could go on in between, so it had slept.
  expect(told().tellsNext(PAGE).passes(1).held(PAGE, LATE).wakes(PAGE).isLate).toBe(true)
})

test("a burial excuses only the time since the end of whoever had to tell the reader", () => {
  const endsAfter = (time: number) =>
    told()
      .keysBy(OTHER)
      .unlockedBy(OTHER)
      .passes(time)
      .tellsNext(OTHER)
      .note(OTHER, Happened.DIED)
      .passes(LATE)
      .note(PAGE, N.BURIED, OTHER - FIRST_PROGRAM)
  expect(endsAfter(0).isLate).toBe(false)
  expect(endsAfter(LATE).isLate).toBe(true)
  expect(endsAfter(0).passes(LATE).isLate).toBe(true)
})

test("pauses at the same time count once", () => {
  const both = () =>
    told()
      .tellsNext(PAGE)
      .note(PAGE, Happened.HELD, LATE)
      .note(PROGRAM, Happened.HELD, LATE)
      .passes(LATE)
      .note(PAGE, Happened.RESUMED)
      .wakes(PAGE)
      .note(PROGRAM, Happened.RESUMED)
  expect(both().isLate).toBe(false)
  expect(both().passes(LATE).isLate).toBe(true)
})

test("the work of others in a pause does not make it longer", () => {
  const held = told()
    .note(PROGRAM, Happened.HELD, 2 * LATE)
    .keysBy(PAGE)
    .unlockedBy(PAGE)
  held.works(LATE).passes(LATE).note(PROGRAM, Happened.RESUMED)
  expect(held.passes(LATE).isLate).toBe(true)
})
