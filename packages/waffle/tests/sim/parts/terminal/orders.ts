/** Somebody at the terminal ends before each of its accesses or stands still with the lock, while others print or the page types. */
import { Flush } from "../../../../kernel/tables/termios.ts"
import { RINGS } from "../../../../kernel/tables/terminal.ts"
import { Signal } from "../../../../kernel/tables/layout.ts"
import type { Access, Case, Pause, ThreadSuite } from "../../engine.ts"
import { LockOrders } from "../../lock/lock-orders.ts"
import { type Search, searchOf } from "../../lock/scripted.ts"
import { MICROSECONDS } from "../../lock/watch.ts"
import { Happened, type Note } from "../../threads.ts"
import { Called } from "../calls.ts"
import { everyEndOf } from "../every-end.ts"
import {
  actorFor,
  Asks,
  FIRST_PROGRAM,
  Key,
  Mode,
  N,
  PAGE,
  Saw,
  senderOf,
  shellOf,
  type TerminalPlan,
  type Typed,
  type Writer,
} from "./plan.ts"
import { TerminalKnown } from "./known.ts"
import {
  ANOTHER_BURIED,
  BEING_TOLD,
  DROPPED_IN_READ,
  DROPPED_WHEN_SHUT,
  HIDDEN_WHEN_SHUT,
  HUNG_UP,
  LINE_IN_READ,
  MORE_ROOM,
  MUTED,
  OUT_OF_TIME,
  PASSED_OVER,
  SEEN_AFTER_TAKING,
  SEEN_FIRST,
  SHOWN_LATE,
  STOP_LEFT_OUT,
  TerminalMoment,
  TOLD_LATER,
  TOLD_OF_KEYS,
  TOLD_OF_ROOM,
  WAKER_ENDED,
} from "./properties.ts"

const WRITER = FIRST_PROGRAM
const writer = (letters: number): Writer => ({ calls: [letters], piece: 1 << 20, polls: false })
/** More than there is room for. */
const LONG = 40_000
const STOPS: Typed = { afterMs: 0, letters: 0, key: Key.STOP }
const INTERRUPTS: Typed = { afterMs: 0, letters: 0, key: Key.INTERRUPT }
const ONE: TerminalPlan = {
  isChecked: false,
  writers: [writer(1)],
  reads: false,
  groups: [0],
  mode: Mode.LINES,
  holdsBack: false,
  asks: [],
  types: [],
  sends: [],
  ends: [],
  mortals: [],
  sizes: [],
}
/** The writer finds no room once more after the page has taken all of the first part. */
const FULL: TerminalPlan = { ...ONE, writers: [writer(2 * LONG)] }
const TWO: TerminalPlan = { ...ONE, writers: [writer(LONG), writer(1)], groups: [0, 0] }

/** The page types when the writer has long ended. */
const LATE: TerminalPlan = { ...ONE, types: [{ afterMs: 20, letters: 3 }] }
/** The page only asks for a size. After a key it would look again as soon as it has shown something. */
const SIZED: TerminalPlan = { ...ONE, sizes: [0] }
/** The page types and asks for a size at once, or also for another one later. */
const ASKED: TerminalPlan = { ...SIZED, types: [{ afterMs: 0, letters: 1 }] }
const ASKED_TWICE: TerminalPlan = { ...ASKED, sizes: [0, 3] }
/** Somebody waits for what the page types. */
const READ: TerminalPlan = { ...ASKED, reads: true, groups: [0, 0] }
/** Until the page has asked for the first of them, and until it has asked for both. */
const [FIRST_MS, BOTH_MS] = [2, 5] as const
/**
 * The writer stands still with the lock until the page has typed and asked for a size. So the writer sees to both when it has given
 * the lock back. There it ends before each access, or stands still until the page has asked for another size.
 */
class Served extends LockOrders<TerminalPlan> {
  *all(): Generator<Case<TerminalPlan>> {
    for (const plan of [SIZED, ASKED, READ])
      for (const [held, own] of this.serves(plan))
        yield this.caseWith([], { plan, pauses: [held], deaths: [[WRITER, own]] })
    for (const [held, own] of this.serves(ASKED))
      yield this.caseWith([], { plan: ASKED_TWICE, pauses: [held, [WRITER, own, BOTH_MS]] })
  }
  /**
   * Where the writer stands still with the lock, and each of its accesses from when it gives that back until it has seen to the page.
   */
  private serves(plan: TerminalPlan): readonly (readonly [held: Pause, own: number])[] {
    this.look([], { plan })
    const held: Pause = [WRITER, this.takes(WRITER)!.own + 1, FIRST_MS]
    this.look([], { plan, pauses: [held] })
    const gives = this.givesBack(WRITER)!
    const last = this.givesBack(WRITER, gives.step)!
    return this.accessesOf(WRITER, gives.step)
      .filter(({ step }) => step <= last.step + 1)
      .map(({ own }) => [held, own])
  }
}
/** A key stops the output, others come with it, and later one starts the output again. */
const MUTES: TerminalPlan = {
  ...ONE,
  writers: [writer(2 * LONG)],
  types: [
    { afterMs: 0, letters: 3, key: Key.STOP },
    { afterMs: 20, letters: 0, key: Key.START },
  ],
}
/** The key that interrupts comes with it. In the second one a letter comes before them, and there is no room to show it. */
const STOPS_AND_INTERRUPTS: TerminalPlan = {
  ...MUTES,
  types: [{ ...STOPS, last: [Key.INTERRUPT] }],
}
const LETTER_BEFORE: TerminalPlan = {
  ...MUTES,
  types: [{ afterMs: 0, letters: 1, isOpen: true, last: [Key.STOP, Key.INTERRUPT] }],
}
/** So many letters that the page may see some of them before the key that interrupts takes the others back. */
const LETTERS_BETWEEN: TerminalPlan = {
  ...MUTES,
  types: [{ afterMs: 0, letters: 300, isOpen: true, key: Key.STOP, last: [Key.INTERRUPT] }],
}
/** A run in which others stand still, and to which more of that may be added. */
type Held = Partial<Case<TerminalPlan>> & Pick<Case<TerminalPlan>, "pauses">
/** When the page can type and hears of output too, the seed decides which comes first. With some of these it types. */
const EITHER_FIRST = Array.from({ length: 20 }, (_, i) => i + 1)
/** Longer than the writer stands still and prints. */
const PRINTED_MS = 2 * BOTH_MS
/** The writer makes no more accesses than these from when it has the lock until it knows whether there is room for the first letter. */
const UNTIL_A_LETTER = 12
/**
 * The ring for output is full when somebody looks at the keys. The writer stands still when it is about to say that it has filled the
 * ring, and the page types meanwhile. After that the page stands still before each access until it has taken some output, so that the
 * writer goes on first. In the last orders the writer has the lock for the keys, and stands still until the page has taken the output.
 */
class Muted extends LockOrders<TerminalPlan> {
  *all(): Generator<Case<TerminalPlan>> {
    for (const plan of [MUTES, STOPS_AND_INTERRUPTS, LETTER_BEFORE])
      yield* this.whileHeld(this.whenFull(plan))
    yield* this.takenMeanwhile(this.whenFull(LETTERS_BETWEEN))
  }
  private whenFull(plan: TerminalPlan): Held {
    this.look([], { plan })
    const fills = this.notes.find(({ kind, b }) => kind === (Saw.OUT as number) && b === RINGS.out)!
    const { own } = this.accessesOf(WRITER).find(({ step }) => step === fills.step)!
    const held: Pause = [WRITER, own, BOTH_MS]
    const seed = EITHER_FIRST.find((one) => this.typesFirst({ seed: one, plan, pauses: [held] }))
    if (seed === undefined) throw new Error("the page always takes the output before it types")
    return { seed, plan, pauses: [held] }
  }
  private typesFirst(one: Partial<Case<TerminalPlan>>): boolean {
    this.look([], one)
    return this.noted(PAGE, Saw.TYPED)!.step < this.takesOutput()
  }
  /** Never, if the output stays stopped. The rules say then that this is wrong. */
  private takesOutput(): number {
    return this.noted(PAGE, Saw.TAIL)?.step ?? Infinity
  }
  private *whileHeld(one: Held): Generator<Case<TerminalPlan>> {
    this.look([], one)
    const types = this.noted(PAGE, Saw.TYPED)!.step
    const takes = this.takesOutput()
    for (const { own, step } of this.accessesOf(PAGE, types)) {
      if (step > takes) return
      yield this.caseWith([], { ...one, pauses: one.pauses.concat([[PAGE, own, PRINTED_MS]]) })
    }
  }
  private *takenMeanwhile(one: Held): Generator<Case<TerminalPlan>> {
    const { pauses, looks } = this.writerFirst(one)
    const takes = this.allTakes(WRITER).findLast(({ step }) => step < looks)!
    for (const { own } of this.accessesOf(WRITER, takes.step).slice(0, UNTIL_A_LETTER))
      yield this.caseWith([], { ...one, pauses: pauses.concat([[WRITER, own, 2 * PRINTED_MS]]) })
  }
  /** The page stands still when it has said that there are keys, and before it takes output. At step `looks` the writer has seen to them. */
  private writerFirst(one: Held): Pick<Held, "pauses"> & { readonly looks: number } {
    this.look([], one)
    for (const { own } of this.accessesOf(PAGE, this.noted(PAGE, Saw.TYPED)!.step)) {
      const pauses = one.pauses.concat([[PAGE, own, PRINTED_MS]])
      this.look([], { ...one, pauses })
      const looks = this.noted(WRITER, Saw.RAW)?.step ?? Infinity
      if (looks < this.takesOutput()) return { pauses, looks }
    }
    throw new Error("the page always takes the output before the writer looks at the keys")
  }
}
/** The shell throws the input away, with new settings or without. */
const dropsWith = (what: Asks, value: number): TerminalPlan => ({
  ...ONE,
  writers: [writer(LONG)],
  asks: [{ afterMs: 0, what, value }],
})
const FRESH = dropsWith(Asks.FRESH, Mode.SILENT)
const DROPS = dropsWith(Asks.DROP, Flush.INPUT)
/**
 * The shell stands still each time it has just got the lock. The page types the key that interrupts meanwhile, and so many letters
 * behind it.
 */
class HeldUp extends LockOrders<TerminalPlan> {
  *all(plan: TerminalPlan, letters = 0): Generator<Case<TerminalPlan>> {
    const shell = actorFor(shellOf(plan))
    this.look([], { plan })
    const { notes } = this
    // The page counts from when it has typed what comes before.
    const typedAt = this.noted(PAGE, Saw.TYPED)?.at ?? 0
    for (const { own, step } of this.allTakes(shell)) {
      const { at } = notes.find((note) => note.step === step)!
      const afterMs = Math.max(0, at - typedAt) / MICROSECONDS + 1
      const key: Typed = { afterMs, letters, key: Key.INTERRUPT }
      const types = plan.types.concat(key)
      yield this.caseWith([], { plan: { ...plan, types }, pauses: [[shell, own + 1, BOTH_MS]] })
    }
  }
}
/**
 * The shell throws everything away, and stands still each time it has just got the lock. Meanwhile the page types and shuts the terminal.
 * So the shell still looks at those keys, and shows them, or as many as the page may see when one of them stops the output.
 */
const DROPS_ALL: TerminalPlan = {
  ...ONE,
  asks: [{ afterMs: 0, what: Asks.DROP, value: Flush.BOTH }],
}
/** By then all of it is typed, and the shell still stands still. */
const TYPED_MS = 3
const TYPED_LAST: readonly (readonly Typed[])[] = [
  [{ afterMs: 0, letters: 3 }],
  [{ afterMs: 0, letters: 300 }, STOPS],
  // The page can't see the sign of the first key yet when the second one stops the output.
  [INTERRUPTS, STOPS],
  [{ ...INTERRUPTS, letters: 3 }, STOPS],
]
/** The output is stopped before that, and letters come that nobody sees. The key that interrupts takes them back too. */
const DROPS_STOPPED: TerminalPlan = {
  ...DROPS_ALL,
  types: [{ ...STOPS, letters: 3 }],
  asks: DROPS_ALL.asks.map((asked) => ({ ...asked, afterMs: BOTH_MS })),
}
class ShutMeanwhile extends LockOrders<TerminalPlan> {
  *all(): Generator<Case<TerminalPlan>> {
    for (const last of TYPED_LAST) yield* this.shutsAfter(DROPS_ALL, last)
    yield* this.shutsAfter(DROPS_STOPPED, [INTERRUPTS, STOPS])
    yield this.betweenLooks()
  }
  /**
   * The shell throws only the input away, and looks at the keys before and after that. The key that interrupts comes before the first
   * look, and the one that stops the output between the two. By then the page could see the sign of the first one, so that has to stay.
   */
  private betweenLooks(): Case<TerminalPlan> {
    const plan: TerminalPlan = {
      ...ONE,
      asks: [{ afterMs: BOTH_MS, what: Asks.DROP, value: Flush.INPUT }],
    }
    const shell = actorFor(shellOf(plan))
    this.look([], { plan })
    const { own, step } = this.takes(shell, this.noted(shell, N.ASKS)!.step)!
    const afterMs = this.notes.find((note) => note.step === step)!.at / MICROSECONDS + 1
    const interrupts: Typed = { ...INTERRUPTS, afterMs }
    const first: Pause = [shell, own + 1, BOTH_MS]
    this.look([], { plan: { ...plan, types: [interrupts] }, pauses: [first] })
    const { step: shown } = this.noted(shell, Saw.SHOWN, step)!
    const second: Pause = [shell, this.accessesOf(shell, shown)[0]!.own, BOTH_MS]
    const types = [interrupts, { ...STOPS, afterMs: BOTH_MS }]
    const shutsAfterMs = afterMs + BOTH_MS + 2
    return this.caseWith([], { plan: { ...plan, types, shutsAfterMs }, pauses: [first, second] })
  }
  private *shutsAfter(
    plan: TerminalPlan,
    [first, ...rest]: readonly Typed[],
  ): Generator<Case<TerminalPlan>> {
    const shell = actorFor(shellOf(plan))
    this.look([], { plan })
    const { notes } = this
    const typedAt = this.noted(PAGE, Saw.TYPED)?.at ?? 0
    for (const { own, step } of this.allTakes(shell)) {
      const { at } = notes.find((note) => note.step === step)!
      const afterMs = Math.max(0, at - typedAt) / MICROSECONDS + 1
      const types = plan.types.concat({ ...first!, afterMs }, rest)
      const shutsAfterMs = typedAt / MICROSECONDS + afterMs + TYPED_MS
      const shut = { ...plan, types, shutsAfterMs }
      yield this.caseWith([], { plan: shut, pauses: [[shell, own + 1, BOTH_MS]] })
    }
  }
}
/** There is also older input. The key throws that away, and then the shell what came behind the key. */
const typedBefore = (plan: TerminalPlan): TerminalPlan => ({
  ...plan,
  types: [{ afterMs: 0, letters: 1 }],
  asks: plan.asks.map((asked) => ({ ...asked, afterMs: BOTH_MS })),
})
const LETTERS_BEHIND = 3
/** A reader has seen fewer keys than it asks for, and waits for more for a tenth of a second. Then the shell throws the input away. */
const ROBBED: TerminalPlan = { ...ONE, reads: true, groups: [0, 0], mode: Mode.TIMED }
const ROBBED_MS = [1, 50, 95] as const
const FEW: Typed = { afterMs: 0, letters: 3, isOpen: true }
/** No other key comes until that time is over, or one does. */
const LATER: readonly (readonly Typed[])[] = [
  [{ afterMs: 200, letters: 5, isOpen: true }],
  [
    { afterMs: 97, letters: 1, isOpen: true },
    { afterMs: 200, letters: 5, isOpen: true },
  ],
]
/** The shell asks for whole lines too. So nobody can read what comes just before the time is over. */
const NO_LINE: readonly Typed[] = [
  { afterMs: 97, letters: 1, isOpen: true },
  { afterMs: 200, letters: 5 },
]
/** The reader is stopped. Another key comes meanwhile, which goes too, and the time is over before the reader goes on. */
const STOPPED_READER: TerminalPlan = {
  ...ROBBED,
  types: [
    FEW,
    { afterMs: 50, letters: 1, isOpen: true },
    { afterMs: 200, letters: 5, isOpen: true },
  ],
  asks: [{ afterMs: 60, what: Asks.DROP, value: Flush.INPUT }],
  sends: [
    { to: 1, afterMs: 10, signal: Signal.STOP },
    { to: 1, afterMs: 110, signal: Signal.CONT },
  ],
}
/** The shell brings the same group to the front once more. That wakes the reader before its time is over, and it finds nothing. */
const WOKEN: TerminalPlan = {
  ...ROBBED,
  types: [FEW, { afterMs: 200, letters: 5, isOpen: true }],
  asks: [
    { afterMs: 10, what: Asks.DROP, value: Flush.INPUT },
    { afterMs: 10, what: Asks.GROUP, value: 0 },
  ],
}
class Robbed extends LockOrders<TerminalPlan> {
  *all(): Generator<Case<TerminalPlan>> {
    for (const afterMs of ROBBED_MS) {
      const asks = [{ afterMs, what: Asks.DROP, value: Flush.INPUT }]
      for (const later of LATER)
        yield this.caseWith([], { plan: { ...ROBBED, asks, types: [FEW].concat(later) } })
      const fresh = [{ afterMs, what: Asks.FRESH, value: Mode.LINES }]
      yield this.caseWith([], { plan: { ...ROBBED, asks: fresh, types: [FEW].concat(NO_LINE) } })
    }
    for (const plan of [STOPPED_READER, WOKEN]) yield this.caseWith([], { plan })
  }
}
/** The reader has got too few keys, or has seen them, when the time that it waits for more is over. */
const SLOW: TerminalPlan = { ...ROBBED, types: [FEW, { afterMs: 200, letters: 5, isOpen: true }] }
/** The shell asks for whole lines. The keys that come then have no line yet, so they are no reason to wait longer. */
const NOT_FOR_IT: TerminalPlan = {
  ...ROBBED,
  asks: [{ afterMs: 3, what: Asks.MODE, value: Mode.LINES }],
  types: [
    FEW,
    { afterMs: 20, letters: 1, isOpen: true },
    { afterMs: 20, letters: 1, isOpen: true },
    { afterMs: 20, letters: 1, isOpen: true },
    { afterMs: 200, letters: 1 },
  ],
}
/** The last key comes just before the reader goes on. */
const [HELD_MS, JUST_BEFORE_MS] = [60, 55] as const
const HELD_BACK: TerminalPlan = {
  ...ROBBED,
  types: [
    FEW,
    { afterMs: JUST_BEFORE_MS, letters: 1, isOpen: true },
    { afterMs: 200, letters: 5, isOpen: true },
  ],
}
const READER = WRITER + 1
/** One key after the other, and each gives the reader more time. */
const ONE_BY_ONE: TerminalPlan = {
  ...ROBBED,
  types: [0, 30, 30]
    .map((afterMs): Typed => ({ afterMs, letters: 1, isOpen: true }))
    .concat({ afterMs: 200, letters: 5, isOpen: true }),
}
/**
 * The shell brings the same group to the front once more, which wakes the reader. When it stands still in the middle of that, the other
 * keys come for a reader that is on no list any more.
 */
const WOKEN_SLOWLY: TerminalPlan = {
  ...ONE_BY_ONE,
  asks: [{ afterMs: 20, what: Asks.GROUP, value: 0 }],
}
/**
 * The reader is stopped while it waits, or as soon as it begins, because it is not in front. Whoever stops it takes it off the list too.
 * The shell brings its group to the front and lets it go on. Then it looks by itself.
 */
const GOES_ON_SLOWLY: readonly TerminalPlan[] = [
  { ...WOKEN_SLOWLY, sends: [{ to: 1, afterMs: 10, signal: Signal.STOP }] },
  { ...WOKEN_SLOWLY, groups: [0, 1], asks: [{ afterMs: 20, what: Asks.GROUP, value: 1 }] },
]
const WAKES_MS = 50
/** Two writers, and the page buries the other one first. */
const TWO_END: TerminalPlan = { ...ONE_BY_ONE, writers: [writer(1), writer(1)], groups: [0, 0, 0] }
const OTHER = WRITER + 1
/**
 * So late the other one ends. The page has to reach the end of that burial before the writer begins, and the core in Rust looks at all
 * open files twice there, for about 17 ms.
 */
const ENDS_FIRST_MS = { rust: 1, typescript: 10 } as const
/** The page stands still in that burial until the writer has the lock. */
const IN_BURIAL_MS = 12
/** The writer stands still when it has given the lock back. The page still does when the writer goes on, and ends. */
const [WRITER_STANDS_MS, PAGE_STANDS_MS] = [5, 10] as const
/** So late the writer begins, and so long it has the lock then. The second key comes meanwhile. */
const [LATE_MS, SECOND_KEY_MS] = [20, 20] as const
/** Another key comes just before the time is over, and soon after that the shell throws it away. */
const GONE_AGAIN: TerminalPlan = {
  ...ROBBED,
  types: [FEW].concat(LATER[1]!),
  asks: [{ afterMs: 110, what: Asks.DROP, value: Flush.INPUT }],
}
/** So long the page has the lock for that key, and so long the reader stands still once it has got the lock. */
const [PAGE_HAS_IT_MS, READER_STANDS_MS] = [8, 20] as const
class OutOfTime extends LockOrders<TerminalPlan> {
  *all(): Generator<Case<TerminalPlan>> {
    for (const plan of [SLOW, NOT_FOR_IT, ONE_BY_ONE, WOKEN_SLOWLY])
      yield this.caseWith([], { plan })
    yield* this.wokenSlowly()
    for (const plan of GOES_ON_SLOWLY) yield* this.goesOnSlowly(plan)
    yield* this.endsBeforeItWakes(ONE_BY_ONE)
    yield* this.buriedOneByOne(TWO_END)
    yield* this.heldBack()
  }
  private *wokenSlowly(): Generator<Case<TerminalPlan>> {
    const plan = WOKEN_SLOWLY
    const shell = actorFor(shellOf(plan))
    this.look([], { plan })
    const { step: from } = this.noted(shell, N.ASKS)!
    const { step: to } = this.noted(shell, N.HAS, from)!
    for (const { own, step } of this.accessesOf(shell, from))
      if (step <= to) yield this.caseWith([], { plan, pauses: [[shell, own, WAKES_MS]] })
  }
  /** The shell has given the lock back, and stands still before the reader hears that it may go on. */
  private *goesOnSlowly(plan: TerminalPlan): Generator<Case<TerminalPlan>> {
    const shell = actorFor(shellOf(plan))
    this.look([], { plan })
    const { step: goesOn } = this.noted(shell, Saw.STOPPED)!
    const { step: from } = this.givesBack(shell, goesOn)!
    const { step: to } = this.takes(shell, from)!
    for (const { own, step } of this.accessesOf(shell, from))
      if (step <= to) yield this.caseWith([], { plan, pauses: [[shell, own, WAKES_MS]] })
  }
  /**
   * The writer looks at the second key and takes the reader off the list. Then it ends before each of its accesses until the reader has
   * heard of the key. In every second order the page stands still before it buries the writer.
   */
  private *endsBeforeItWakes(plan: TerminalPlan): Generator<Case<TerminalPlan>> {
    const pauses = this.untilTheSecondKey({ plan, pauses: [[WRITER, 1, LATE_MS]] })
    const { step: from } = this.noted(WRITER, Saw.WAITING)!
    const gives = this.givesBack(WRITER, from)!
    const { step: to } = this.takes(WRITER, gives.step)!
    for (const { own, step } of this.accessesOf(WRITER, from)) {
      if (step > to) return
      const ended = { plan, pauses, deaths: [[WRITER, own]] as const }
      yield this.caseWith([], ended)
      this.look([], ended)
      const [buries] = this.accessesOf(PAGE, this.noted(WRITER, Happened.DIED)!.step)
      const waits: Pause = [PAGE, buries!.own, WAKES_MS]
      yield this.caseWith([], { ...ended, pauses: pauses.concat([waits]) })
    }
  }
  /**
   * The other writer ends. The page has woken everybody for that, but is not through with the burial, when the writer takes the
   * reader off the list. The writer ends before it has woken the reader, and only then is the page through with the other one. It
   * stands still once more before it buries the writer.
   */
  private *buriedOneByOne(plan: TerminalPlan): Generator<Case<TerminalPlan>> {
    const one = this.endsFirst(plan)
    const pauses = this.untilTheSecondKey(one)
    const gives = this.givesBack(WRITER, this.noted(WRITER, Saw.WAITING)!.step)!
    const ended: Held = {
      ...one,
      pauses: pauses.concat([[WRITER, gives.own + 1, WRITER_STANDS_MS]]),
      deaths: one.deaths!.concat([[WRITER, gives.own + 2]]),
    }
    this.look([], ended)
    const { step: to } = this.noted(PAGE, N.BURIED)!
    const { step: from } = this.givesBack(PAGE, this.lastTake(PAGE, to).step)!
    for (const { own, step } of this.accessesOf(PAGE, from - 1)) {
      if (step > to) return
      const stands = ended.pauses.concat([[PAGE, own, PAGE_STANDS_MS]])
      this.look([], { ...ended, pauses: stands })
      const [next] = this.accessesOf(PAGE, this.noted(PAGE, N.BURIED)!.step)
      yield this.caseWith([], { ...ended, pauses: stands.concat([[PAGE, next!.own, WAKES_MS]]) })
    }
  }
  /** The other writer ends. The page has woken everybody then, and stands still before it has the lock for the last time there. */
  private endsFirst(plan: TerminalPlan): Held {
    const endsMs = this.suite.wasm ? ENDS_FIRST_MS.rust : ENDS_FIRST_MS.typescript
    const pauses: readonly Pause[] = [
      [WRITER, 1, LATE_MS],
      [OTHER, 1, endsMs],
    ]
    const deaths = [[OTHER, 2]] as const
    this.look([], { plan, pauses, deaths })
    const { own } = this.lastTake(PAGE, this.noted(PAGE, N.BURIED)!.step)
    return { plan, pauses: pauses.concat([[PAGE, own, IN_BURIAL_MS]]), deaths }
  }
  /** Of the lock, before that step. */
  private lastTake(who: number, before: number): Access {
    return this.allTakes(who).findLast(({ step }) => step < before)!
  }
  /** The writer has the lock when the second key comes, and looks at it after that. `notes` are those of such a run then. */
  private untilTheSecondKey(one: Held): readonly Pause[] {
    this.look([], one)
    const held: Pause = [WRITER, this.takes(WRITER)!.own + 1, SECOND_KEY_MS]
    const pauses = one.pauses.concat([held])
    this.look([], { ...one, pauses })
    return pauses
  }
  private *heldBack(): Generator<Case<TerminalPlan>> {
    // The core looks at the clock, and then the reader stands still before it has the lock, or anywhere else until it gives that back.
    const plan = HELD_BACK
    this.look([], { plan })
    const { step: from } = this.noted(PAGE, Saw.TYPED)!
    const { step: to } = this.givesBack(READER, from)!
    for (const { own, step } of this.accessesOf(READER, from))
      if (step <= to) yield this.caseWith([], { plan, pauses: [[READER, own, HELD_MS]] })
  }
  /**
   * Another key comes when the reader has the lock and takes some, and it stands still there before each of its accesses. Once it has
   * taken them, that key is for its next call. The core in Rust takes the first keys at once, and the one in TypeScript when the time
   * is over.
   */
  *seesOneMore(plan: TerminalPlan): Generator<Case<TerminalPlan>> {
    this.look([], { plan })
    const { at, step } = this.noted(READER, N.GOT)!
    const { step: from } = this.lastTake(READER, step)
    const { step: to } = this.givesBack(READER, from)!
    const afterMs = (at - this.noted(PAGE, Saw.TYPED)!.at) / MICROSECONDS + HELD_MS / 2
    const [first, ...later] = plan.types
    const types = [first!, { afterMs, letters: 1, isOpen: true }].concat(later)
    for (const { own, step: next } of this.accessesOf(READER, from))
      if (next <= to)
        yield this.caseWith([], { plan: { ...plan, types }, pauses: [[READER, own, HELD_MS]] })
  }
  /**
   * The page has the lock when the time is over, so the reader waits for that. Then the reader stands still before each of its accesses
   * until it has had the lock twice, and the keys go meanwhile. The core in Rust has the lock the first time only to try again.
   */
  *waitsForTheLock(plan: TerminalPlan): Generator<Case<TerminalPlan>> {
    this.look([], { plan })
    const { step: first } = this.noted(PAGE, Saw.TYPED)!
    const { step: typed } = this.noted(PAGE, Saw.TYPED, first)!
    const held: Pause = [PAGE, this.takes(PAGE, typed)!.own + 1, PAGE_HAS_IT_MS]
    this.look([], { plan, pauses: [held] })
    const [once, twice] = this.allTakes(READER, typed)
    const { step: to } = this.givesBack(READER, twice!.step)!
    for (const { own, step } of this.accessesOf(READER, once!.step - 1))
      if (step <= to)
        yield this.caseWith([], { plan, pauses: [held, [READER, own, READER_STANDS_MS]] })
  }
}
/** While the reader waits for more keys than there are, or for the first one, the shell asks for whole lines. Then a short one comes. */
const LINED: TerminalPlan = {
  ...ROBBED,
  asks: [{ afterMs: 10, what: Asks.MODE, value: Mode.LINES }],
}
const ONE_KEY: Typed = { afterMs: 0, letters: 1, isOpen: true }
const SHORT_LINE: Typed = { afterMs: 20, letters: 1 }
class Lined extends LockOrders<TerminalPlan> {
  *all(): Generator<Case<TerminalPlan>> {
    for (const types of [[SHORT_LINE], [ONE_KEY, SHORT_LINE]])
      yield this.caseWith([], { plan: { ...LINED, types } })
  }
}
/** A writer finds no room. In that try it stands still before each of its accesses, until the page has taken all that was printed. */
class OutOfRoom extends LockOrders<TerminalPlan> {
  *all(plan: TerminalPlan): Generator<Case<TerminalPlan>> {
    this.look([], { plan })
    const sleeps = this.noted(WRITER, Called.SLEEPS)!.step
    const begins = this.allTakes(WRITER).findLast(({ step }) => step < sleeps)!.step
    for (const { own, step } of this.accessesOf(WRITER, begins)) {
      if (step > sleeps) return
      yield this.caseWith([], { plan, pauses: [[WRITER, own, BOTH_MS]] })
    }
  }
}
/** Until the writer begins, the page stands still before each of its accesses. The writer prints then, and all leave the terminal. */
class LateLook extends LockOrders<TerminalPlan> {
  *all(plan: TerminalPlan): Generator<Case<TerminalPlan>> {
    this.look([], { plan })
    const begins = this.noted(WRITER, N.BEGINS)!.step
    for (const { own, step } of this.accessesOf(PAGE)) {
      if (step > begins) return
      yield this.caseWith([], { plan, pauses: [[PAGE, own, BOTH_MS]] })
    }
  }
}
/** More than the ring for typed keys holds, and a program that reads all of it. The page types the rest as soon as it hears of room. */
const PASTE: TerminalPlan = {
  ...ONE,
  reads: true,
  groups: [0, 0],
  mode: Mode.KEYS,
  types: [{ afterMs: 0, letters: 9000, isOpen: true }],
}
/** When somebody types on, and when the page ends a Worker. */
const [TYPES_ON_MS, ENDS_MS] = [50, 55] as const
/** The one that ends stands still from before the first of them. A browser may take two seconds to end a Worker, and by then it is gone. */
const UNTIL_ENDED_MS = 2100
/** Somebody types on. So the page looks for room while nobody has told it of any. After that it ends the writer. */
const LONGER: TerminalPlan = {
  ...PASTE,
  types: PASTE.types.concat({ afterMs: TYPES_ON_MS, letters: 3, isOpen: true }),
  ends: [{ program: 0, afterMs: ENDS_MS, marked: false }],
}
/** Only the reader is there. The page would also type on because of output. */
const QUIET: TerminalPlan = { ...PASTE, writers: [], groups: [0] }
/**
 * The page has looked by itself for the fourth time by then, and does so again only after a second. In Rust it takes a quarter of a
 * second here to look at all of the keys.
 */
const FULL_FOR_MS = 400
/** The shell throws away as much as there was room for, and the page types the rest. */
const THROWN_AWAY: TerminalPlan = {
  ...QUIET,
  asks: [{ afterMs: 0, what: Asks.DROP, value: Flush.INPUT }],
}
/**
 * The first program stands still with the lock until the page has filled the ring for typed keys. So this program takes the first of
 * them when it has given the lock back. From the last of these on it ends before each of its accesses, or stands still there until it
 * is ended. In one order it lives on, and in the last one the shell stands still like that.
 */
class TypedOver extends LockOrders<TerminalPlan> {
  *all(): Generator<Case<TerminalPlan>> {
    const typedOver = this.holds(PASTE, FIRST_MS)
    for (const { own } of this.lastOfFirstKeys())
      yield this.caseWith([], { plan: LONGER, pauses: [typedOver, [WRITER, own, UNTIL_ENDED_MS]] })
    const held = this.holds(QUIET, FULL_FOR_MS)
    const told = this.lastOfFirstKeys()
    yield this.caseWith([], { plan: QUIET, pauses: [held] })
    for (const { own } of told)
      yield this.caseWith([], { plan: QUIET, pauses: [held], deaths: [[WRITER, own]] })
    yield this.thrownAway()
  }
  private thrownAway(): Case<TerminalPlan> {
    const plan = THROWN_AWAY
    const shell = actorFor(shellOf(plan))
    this.look([], { plan })
    const { step } = this.noted(shell, N.ASKS)!
    const { own } = this.takes(shell, step)!
    return this.caseWith([], { plan, pauses: [[shell, own + 1, FULL_FOR_MS]] })
  }
  /** Afterwards `notes` are those of a run in which the program stands still for so long. */
  private holds(plan: TerminalPlan, ms: number): Pause {
    this.look([], { plan })
    const held: Pause = [WRITER, this.takes(WRITER)!.own + 1, ms]
    this.look([], { plan, pauses: [held] })
    return held
  }
  /** From when it has taken the last key of its first change until it has given the lock back, and told whom it had to. */
  private lastOfFirstKeys(): readonly Access[] {
    const first = this.noted(WRITER, Saw.RAW)!
    const counts = this.noted(WRITER, Saw.WHOLE, first.step)!
    const isLastKey = ({ actor, kind, step }: Note): boolean =>
      actor === WRITER && kind === (Saw.RAW as number) && step <= counts.step
    const { step: from } = this.notes.findLast(isLastKey)!
    const gives = this.givesBack(WRITER, counts.step)!
    const { step: to } = this.takes(WRITER, gives.step) ?? gives
    return this.accessesOf(WRITER, from - 1).filter(({ step }) => step <= to)
  }
}
/** A program is stopped, and one in another group has not begun when the shell ends. */
const STOPPED: TerminalPlan = {
  ...ONE,
  writers: [writer(1), writer(1)],
  groups: [0, 1],
  sends: [{ to: 0, afterMs: 0, signal: Signal.STOP }],
}
/** Longer than the shell takes. */
const NOT_BEGUN: Pause = [WRITER + 1, 1, 5]

/** `suite` has one of the two cores. */
export function terminalSearchesOf(suite: ThreadSuite<TerminalPlan>) {
  const dropSearch = (plan: TerminalPlan): Search =>
    searchOf(
      suite,
      [SEEN_FIRST],
      (runner) => new HeldUp(runner, suite, plan, PAGE).all(plan),
      (runner) => new HeldUp(runner, suite, plan, PAGE).all(typedBefore(plan), LETTERS_BEHIND),
    )
  return {
    "every-end-of-a-writer": everyEndOf(suite, {
      plans: [ONE],
      mortal: WRITER,
      first: WRITER,
      reaches: [TOLD_LATER],
    }),
    "every-end-of-a-writer-while-another-waits": everyEndOf(suite, {
      plans: [TWO],
      mortal: WRITER,
      first: WRITER,
      reaches: [TOLD_LATER, TerminalMoment.BROKEN],
    }),
    "every-end-of-a-writer-before-keys": everyEndOf(suite, {
      plans: [LATE],
      mortal: WRITER,
      first: WRITER,
      reaches: [TOLD_LATER],
    }),
    "a-writer-that-sees-to-the-page": searchOf(suite, [TerminalMoment.UNDONE], (runner) =>
      new Served(runner, suite, ASKED, PAGE).all(),
    ),
    "every-stop-of-a-writer-without-room": searchOf(suite, [TerminalMoment.FULL], (runner) =>
      new OutOfRoom(runner, suite, FULL, PAGE).all(FULL),
    ),
    "every-stop-of-the-page-in-its-first-look": searchOf(suite, [SHOWN_LATE], (runner) =>
      new LateLook(runner, suite, ONE, PAGE).all(ONE),
    ),
    "a-paste-longer-than-its-ring": searchOf(
      suite,
      suite.wasm
        ? [TerminalMoment.UNDONE, TOLD_OF_ROOM]
        : [TerminalMoment.UNDONE, TOLD_OF_ROOM, TerminalKnown.ROOM_OF_AN_ENDED_WORKER],
      (runner) => new TypedOver(runner, suite, PASTE, PAGE).all(),
    ),
    "keys-after-the-output-is-stopped": searchOf(
      suite,
      [MUTED, STOP_LEFT_OUT, MORE_ROOM],
      (runner) => new Muted(runner, suite, MUTES, PAGE).all(),
    ),
    "keys-while-the-settings-change": dropSearch(FRESH),
    "keys-while-the-input-is-thrown-away": dropSearch(DROPS),
    "a-terminal-shut-while-it-is-emptied": searchOf(
      suite,
      [DROPPED_WHEN_SHUT, HIDDEN_WHEN_SHUT],
      (runner) => new ShutMeanwhile(runner, suite, DROPS_ALL, PAGE).all(),
    ),
    "input-thrown-away-during-a-read": searchOf(
      suite,
      // Only the core in TypeScript does this wrong.
      suite.wasm ? [DROPPED_IN_READ] : [DROPPED_IN_READ, TerminalKnown.END_OF_DROPPED_INPUT],
      (runner) => new Robbed(runner, suite, ROBBED, PAGE).all(),
    ),
    "a-line-during-a-read": searchOf(
      suite,
      suite.wasm ? [LINE_IN_READ] : [LINE_IN_READ, TerminalKnown.LINE_ENDS_A_READ],
      (runner) => new Lined(runner, suite, LINED, PAGE).all(),
    ),
    "a-read-out-of-time": searchOf(
      suite,
      [OUT_OF_TIME, TOLD_OF_KEYS, BEING_TOLD, WAKER_ENDED, ANOTHER_BURIED],
      (runner) => new OutOfTime(runner, suite, SLOW, PAGE).all(),
    ),
    "a-key-just-after-a-read-has-taken-some": searchOf(suite, [SEEN_AFTER_TAKING], (runner) =>
      new OutOfTime(runner, suite, SLOW, PAGE).seesOneMore(SLOW),
    ),
    "a-read-out-of-time-that-waits-for-the-lock": searchOf(
      suite,
      suite.wasm ? [PASSED_OVER] : [DROPPED_IN_READ],
      (runner) => new OutOfTime(runner, suite, GONE_AGAIN, PAGE).waitsForTheLock(GONE_AGAIN),
    ),
    "every-end-of-a-shell": everyEndOf(suite, {
      plans: [STOPPED],
      mortal: actorFor(shellOf(STOPPED)),
      first: actorFor(senderOf(STOPPED)),
      pauses: [NOT_BEGUN],
      reaches: [HUNG_UP],
    }),
  }
}
