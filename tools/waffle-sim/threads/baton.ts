/**
 * Decides who goes on. Every actor is a real thread, and all but one of them sleep. The one whose turn it is asks before
 * each access to shared memory, and makes the choice itself from the state that all of them share. So going on costs
 * almost nothing, and only a change of actors costs two threads their sleep.
 */
import {
  A,
  ACTORS_AT,
  below,
  C,
  CHANGE_POINTS,
  type ControlMemory,
  draw,
  End,
  MAX_NOTES,
  MAX_PAUSES,
  MAX_SWITCHES,
  NEVER,
  NOTE_WORDS,
  NOTES_AT,
  PAUSE_WORDS,
  PAUSES_AT,
  POINTS_AT,
  Policy,
  Q,
  Result,
  Status,
  SWITCH_WORDS,
  SWITCHES_AT,
  T,
  Turn,
  WAITERS,
  WAITERS_AT,
  WaiterState,
  writeText,
} from "./control.ts"
import { rest } from "./rest.ts"
import { Happened } from "./subject.ts"

/** What one access takes, when a case says nothing else. */
const STEP_MS = 0.001
const MICROSECONDS = 1000
/** A Worker that was told to stop goes on for a while. Browsers wait up to two seconds for one that sleeps. */
const LAST_STEPS = [1, 20, 400, 6000] as const
const LAST_SLEEP_MS = [1, 10, 100, 2000] as const
/** After this many accesses that found the same value at the same place, an actor only waits for somebody else. */
const SPINNING = 4
/** After so many of them a script lets somebody else go on, and time passes faster when nobody else can. */
const PATIENCE = 1000
/** How many more of those a run may make than of all others. */
const SPINS_PER_STEP = 16
/** Whoever waits for ever by asking every millisecond takes few steps. This is longer than any limit in the code under test. */
const MOST_MS = 300_000

/** The chance that one of these actors is put aside before an atomic store or swap, and for how long it can be. */
export interface Asides {
  readonly who: readonly number[]
  readonly odds: number
  /** The chance where the code itself says that others must not come in between, or may. */
  readonly oddsAtRisk: number
  readonly ms: readonly number[]
}
/** What a case says about turns and time. Each actor picks out what is about itself. */
export interface Timing {
  readonly script: readonly (readonly [actor: number, step: number, to: number])[]
  readonly pauses: readonly (readonly [actor: number, step: number, ms: number])[]
  readonly stepMs?: number | undefined
  readonly asides?: Asides | undefined
}

/** Ends an actor's code at the access that it was about to make. Nothing that it still runs reaches shared memory. */
export class Over extends Error {}
/** What an access throws where the actor's code is cut off. */
export class CutOff extends Error {}
/** The same when the actor is ended there. Its code can still tidy up, and does nothing else any more. */
export class Ended extends CutOff {}

export class Baton {
  readonly c: Int32Array
  readonly t: Float64Array
  /** Reads a word under test, which is no step. */
  peek: (memory: number, address: number) => number = () => 0
  /** Set once this actor may touch nothing any more. */
  over: Over | undefined
  /** Accesses before which a script gives the turn to somebody. */
  private readonly script = new Map<number, number>()
  /** The last access, and how often it came again. */
  private address = -1
  private value = 0
  private again = 0
  private readonly row: number
  private readonly actors: number
  private readonly policy: Policy

  /** Accesses before which this actor is put aside, and for how long. */
  private readonly pauses = new Map<number, number>()
  private readonly stepMs: number
  private readonly asides: Asides | undefined

  constructor(
    readonly memory: ControlMemory,
    readonly me: number,
    { script, pauses, stepMs = STEP_MS, asides }: Timing,
  ) {
    this.c = new Int32Array(memory.words)
    this.t = new Float64Array(memory.times)
    this.row = ACTORS_AT + me * A.WORDS
    this.actors = this.c[C.ACTORS]!
    this.policy = this.c[C.POLICY]!
    this.stepMs = stepMs
    this.asides = asides?.who.includes(me) ? asides : undefined
    for (const [actor, step, to] of script) if (actor === me) this.script.set(step, to)
    for (const [actor, step, ms] of pauses) if (actor === me) this.pauses.set(step, ms)
  }

  get clock(): number {
    return this.t[T.CLOCK]!
  }
  /** Accesses that this actor has made. */
  get steps(): number {
    return this.c[this.row + A.STEPS]!
  }
  statusOf(actor: number): Status {
    return this.c[ACTORS_AT + actor * A.WORDS + A.STATUS]!
  }

  /** The access before which this actor's code is cut off. */
  private cutAt = Infinity
  /** After so many more. */
  cutOff(steps: number): void {
    this.cutAt = this.steps + steps
  }
  private cut(): never {
    this.cutAt = Infinity
    this.note(this.me, Happened.CUT_OFF)
    throw new CutOff("cut off")
  }
  /** Set by code that has looked at something and acts on it with its next access. */
  private isAtRisk = false
  /** See `Context.atRisk`. */
  readonly atRisk = (): void => void (this.isAtRisk = true)
  /** Before an access. Somebody else may go on first, and this actor may die here. `isTold` when the access tells others something. */
  step(odds: C.PLAIN_ODDS | C.ATOMIC_ODDS, isTold = false): void {
    const { c, t, row } = this
    const step = this.count()
    t[T.CLOCK]! += this.stepMs
    if (c[C.DYING]! > 0) this.endSleepers()
    if (c[row + A.INSIDE] === 0) this.endOrCut(step)
    const pause = this.pauses.get(step) ?? this.aside(isTold)
    this.isAtRisk = false
    if (pause !== undefined) return this.stopFor(pause, step)
    if (this.isOutOfPatience) this.hurry()
    this.giveTo(this.choose(step, odds), step)
  }
  /** The same in the middle of a call of the browser itself: this actor neither ends there nor is its code cut off. */
  stepInside(odds: C.PLAIN_ODDS | C.ATOMIC_ODDS): void {
    const { c, row } = this
    c[row + A.INSIDE] = 1
    this.step(odds)
    c[row + A.INSIDE] = 0
  }
  private endOrCut(step: number): void {
    if (step >= this.c[this.row + A.DIES_AT]!) this.endHere(step)
    if (step > this.cutAt) this.cut()
  }
  /**
   * Whether the system takes the processor away just before an atomic store or swap. What a thread has looked at is old when
   * it goes on, and that is where code goes wrong that looks first and acts later.
   */
  private aside(isTold: boolean): number | undefined {
    const { asides, c } = this
    if (!asides || !(isTold || this.isAtRisk) || c[C.PAUSES]! >= MAX_PAUSES) return undefined
    const odds = this.isAtRisk ? asides.oddsAtRisk : asides.odds
    // From the numbers that a script does not use, or the ends of others would move when it repeats a run.
    if (draw(c, C.SCHEDULE) >= odds * 2 ** 32) return undefined
    return asides.ms[below(c, C.SCHEDULE, asides.ms.length)]
  }
  private recordPause(step: number, ms: number): void {
    const { c } = this
    this.note(this.me, Happened.HELD, Math.round(ms * MICROSECONDS))
    const n = c[C.PAUSES]!
    if (n >= MAX_PAUSES) return
    const at = PAUSES_AT + n * PAUSE_WORDS
    c[at] = this.me
    c[at + 1] = step
    c[at + 2] = Math.round(ms * MICROSECONDS)
    c[C.PAUSES] = n + 1
  }
  private stopFor(ms: number, step: number): void {
    this.recordPause(step, ms)
    this.standStill(ms, step)
  }
  /** The program itself says that its thread has something else to do. */
  busy(ms: number): void {
    this.note(this.me, Happened.HELD, Math.round(ms * MICROSECONDS))
    this.standStill(ms, this.count())
  }
  /** The others go on meanwhile, and find whatever it was in the middle of. */
  private standStill(ms: number, step: number): void {
    const { c, t, row, me } = this
    c[row + A.STATUS] = Status.PAUSED
    t[T.DEADLINE + me] = this.clock + ms
    this.giveTo(this.successor(step), step)
    t[T.DEADLINE + me] = Infinity
  }
  /** Whether this actor ends at its next access. */
  get isLast(): boolean {
    return this.steps + 1 >= this.c[this.row + A.DIES_AT]!
  }
  private count(): number {
    const { c, row } = this
    if (this.over) throw this.over
    this.settle()
    c[C.STEPS]!++
    if (this.isSpinning) c[C.SPINS]!++
    const isEndless =
      c[C.STEPS]! - c[C.SPINS]! > c[C.LIMIT]! || c[C.SPINS]! > c[C.LIMIT]! * SPINS_PER_STEP
    if (isEndless || this.clock > MOST_MS) this.finish(End.ENDLESS)
    return ++c[row + A.STEPS]!
  }
  /**
   * Tells what the last access of code in WebAssembly has done. Such code asks before it, and nothing comes back afterwards, so this
   * runs before anything else happens.
   */
  pending: (() => void) | undefined
  settle(): void {
    const { pending } = this
    this.pending = undefined
    pending?.()
  }
  /** What an access found or left. */
  saw(address: number, value: number): void {
    this.again = address === this.address && value === this.value ? this.again + 1 : 0
    this.address = address
    this.value = value
  }
  private get isSpinning(): boolean {
    return this.again >= SPINNING
  }
  private get isOutOfPatience(): boolean {
    return this.again >= PATIENCE && this.again % PATIENCE === 0
  }
  /** Only time can end this loop, if anything can. So as much of it passes as the loop has taken already, or less when somebody else has a time limit before that. */
  private hurry(): void {
    const { t, me } = this
    let until = this.clock + this.again * this.stepMs
    for (let actor = 0; actor < this.actors; actor++) {
      if (actor === me) continue
      if (this.isReady(actor)) return
      if (isWaiting(this.statusOf(actor))) until = Math.min(until, t[T.DEADLINE + actor]!)
    }
    t[T.CLOCK] = Math.max(this.clock, until)
  }

  // Who goes on

  private choose(step: number, odds: C.PLAIN_ODDS | C.ATOMIC_ODDS): number {
    const { c, me } = this
    if (this.policy === Policy.SCRIPT) {
      const to = this.script.get(step)
      if (to !== undefined && this.isReady(to)) return to
      return this.isOutOfPatience ? this.anotherOne() : me
    }
    if (this.isSpinning) return this.anotherOne()
    if (this.policy === Policy.RANDOM)
      return draw(c, C.SCHEDULE) < c[odds]! >>> 0 ? this.anyone() : me
    for (let i = 0; i < CHANGE_POINTS; i++)
      if (c[POINTS_AT + i] === c[C.STEPS]) c[this.row + A.PRIORITY] = --c[C.LOWEST]!
    // A strict order never lets the others in while one of them asks again and again.
    if (c[C.STEPS]! > c[C.LIMIT]! >> 1 && draw(c, C.SCHEDULE) < c[odds]! >>> 0) return this.anyone()
    return this.first()
  }
  /** Somebody else has to go on. Answers this actor when only its own time limit could help. */
  private successor(step: number): number {
    while (!this.someoneReady()) {
      // The last one may just have been ended while it slept.
      if (this.c[C.UNFINISHED] === 0) this.finish(End.FINISHED)
      if (!this.advance()) this.finish(End.STUCK)
    }
    if (this.policy === Policy.RANDOM) return this.anyone()
    if (this.policy === Policy.PRIORITY) return this.first()
    const to = this.script.get(step)
    return to !== undefined && this.isReady(to) ? to : this.usual()
  }
  private isReady(actor: number): boolean {
    const status = this.statusOf(actor)
    if (status === Status.RUNNABLE) return true
    return isWaiting(status) && this.t[T.DEADLINE + actor]! <= this.clock
  }
  private someoneReady(): boolean {
    for (let actor = 0; actor < this.actors; actor++) if (this.isReady(actor)) return true
    return false
  }
  /** Who goes on when nothing says otherwise. */
  private usual(): number {
    if (this.isReady(this.me)) return this.me
    for (let actor = 0; ; actor++) if (this.isReady(actor)) return actor
  }
  private anyone(): number {
    let count = 0
    for (let actor = 0; actor < this.actors; actor++) if (this.isReady(actor)) count++
    let left = below(this.c, C.SCHEDULE, count)
    for (let actor = 0; ; actor++) if (this.isReady(actor) && left-- === 0) return actor
  }
  /** This actor cannot get further by itself, so every other one goes before it. */
  private anotherOne(): number {
    const { c, row, me } = this
    c[row + A.PRIORITY] = --c[C.LOWEST]!
    if (this.policy === Policy.PRIORITY) return this.first()
    const next = this.anyone()
    return next === me ? this.anyone() : next
  }
  private first(): number {
    let best = -1
    for (let actor = 0; actor < this.actors; actor++) {
      if (!this.isReady(actor)) continue
      if (best < 0 || this.priorityOf(actor) > this.priorityOf(best)) best = actor
    }
    return best
  }
  private priorityOf(actor: number): number {
    return this.c[ACTORS_AT + actor * A.WORDS + A.PRIORITY]!
  }
  /** Nobody can go on, so time passes until somebody's limit. False when nobody has one. */
  private advance(): boolean {
    const { c, t } = this
    let at = Infinity
    // Whoever is only put aside may still wake the others by itself.
    let isPaused = false
    for (let actor = 0; actor < this.actors; actor++) {
      const status = this.statusOf(actor)
      if (status === Status.PAUSED) isPaused = true
      if (isWaiting(status)) at = Math.min(at, t[T.DEADLINE + actor]!)
      if (this.mayEnd(actor)) at = Math.min(at, t[T.DIES_BY + actor]!)
    }
    if (at === Infinity) return false
    t[T.CLOCK] = Math.max(at, this.clock)
    this.endSleepers()
    for (let i = 0; i < c[C.WAITING]! && !isPaused; i++) this.noteMissed(WAITERS_AT + i * Q.WORDS)
    return true
  }
  /** Whoever changed the word had time to say so, because everybody else has nothing left to do. */
  private noteMissed(at: number): void {
    const { c } = this
    const state: WaiterState = c[at + Q.STATE]!
    const isUnaware = state === WaiterState.SYNC || state === WaiterState.ASYNC
    if (!isUnaware || c[at + Q.MISSED] || c[at + Q.MEMORY] === 0) return
    if (this.peek(c[at + Q.MEMORY]!, c[at + Q.ADDRESS]!) === c[at + Q.VALUE]) return
    c[at + Q.MISSED] = 1
    this.note(c[at + Q.ACTOR]!, Happened.MISSED, c[at + Q.MEMORY]!, c[at + Q.ADDRESS]!)
  }
  /** All actors write into one list, so the order of what they say is known. */
  note(actor: number, kind: number, a = 0, b = 0, d = 0): void {
    const { c } = this
    const n = c[C.NOTES]!
    if (n >= MAX_NOTES) throw new Error("too many notes")
    const at = NOTES_AT + n * NOTE_WORDS
    const now = Math.round(this.clock * MICROSECONDS)
    for (const [i, word] of [actor, kind, a, b, d, c[C.STEPS]!, now].entries()) c[at + i] = word
    c[C.NOTES] = n + 1
  }

  // Turns

  private giveTo(next: number, step: number): void {
    if (next !== this.usual()) this.record(step, next)
    if (this.statusOf(next) !== Status.RUNNABLE) this.wakeLate(next)
    if (next === this.me) return
    this.give(next)
    this.awaitTurn()
  }
  private record(step: number, next: number): void {
    const { c } = this
    const n = c[C.SWITCHES]!
    if (n >= MAX_SWITCHES) return
    const at = SWITCHES_AT + n * SWITCH_WORDS
    c[at] = this.me
    c[at + 1] = step
    c[at + 2] = next
    c[C.SWITCHES] = n + 1
  }
  /** Its time limit has passed. */
  private wakeLate(actor: number): void {
    const { c } = this
    const row = ACTORS_AT + actor * A.WORDS
    for (let i = 0; i < c[C.WAITING]!; i++) {
      const at = WAITERS_AT + i * Q.WORDS
      if (c[at + Q.STATE] === WaiterState.SYNC && c[at + Q.ACTOR] === actor)
        c[at + Q.STATE] = WaiterState.FREE
    }
    c[row + A.STATUS] = Status.RUNNABLE
    c[row + A.RESULT] = Result.TIMED_OUT
  }
  give(actor: number): void {
    const at = ACTORS_AT + actor * A.WORDS + A.TURN
    Atomics.store(this.c, at, Turn.OURS)
    Atomics.notify(this.c, at)
  }
  awaitTurn(): void {
    const at = this.row + A.TURN
    while (Atomics.compareExchange(this.c, at, Turn.OURS, Turn.ANOTHERS) !== Turn.OURS)
      rest(this.c, at, Turn.ANOTHERS)
    if (this.c[C.END] !== End.NONE) throw this.leave("the run is over")
    if (this.statusOf(this.me) === Status.DEAD) throw this.leave("ended while it slept")
  }
  private leave(why: string): Over {
    this.over = new Over(why)
    return this.over
  }

  // Waits and wakes

  /** `Atomics.wait` once the word was found to be as expected. */
  sleep(memory: number, address: number, ms: number): Result {
    this.enqueue(WaiterState.SYNC, memory, address)
    const result = this.rest(Status.ASLEEP, this.clock + ms)
    if (this.isLast && this.c[this.row + A.GOES_ON] !== 0) this.endHere(this.steps)
    return result
  }
  /** The event loop has nothing to do until then, or until something happens. */
  idle(until: number): void {
    this.rest(Status.IDLE, until)
  }
  private rest(status: Status, until: number): Result {
    const { c, t, row, me } = this
    const step = this.count()
    c[row + A.STATUS] = status
    c[row + A.RESULT] = Result.NONE
    t[T.DEADLINE + me] = until
    this.giveTo(this.successor(step), step)
    t[T.DEADLINE + me] = Infinity
    return c[row + A.RESULT]!
  }
  enqueue(state: WaiterState.SYNC | WaiterState.ASYNC, memory: number, address: number): number {
    const { c } = this
    for (let i = 0; i < WAITERS; i++) {
      const at = WAITERS_AT + i * Q.WORDS
      if (c[at + Q.STATE] !== WaiterState.FREE) continue
      c[C.WAITING] = Math.max(c[C.WAITING]!, i + 1)
      c[at + Q.STATE] = state
      c[at + Q.ACTOR] = this.me
      c[at + Q.MEMORY] = memory
      c[at + Q.ADDRESS] = address
      c[at + Q.ORDER] = c[C.ORDER]!++
      c[at + Q.VALUE] = memory === 0 ? 0 : this.peek(memory, address)
      c[at + Q.MISSED] = 0
      return at
    }
    throw new Error("too many waits at once for the scheduler")
  }
  /** A promise of `waitAsync` is settled, by a wake or by time. */
  dequeue(waiter: number): void {
    this.c[waiter + Q.STATE] = WaiterState.FREE
  }
  isNotified(waiter: number): boolean {
    return this.c[waiter + Q.STATE] === WaiterState.NOTIFIED
  }
  /** Wakes the oldest first, as the specification has it, and answers whom. */
  notify(memory: number, address: number, count: number): readonly number[] {
    const woken: number[] = []
    while (woken.length < count) {
      const at = this.oldest(memory, address)
      if (at < 0) return woken
      woken.push(this.c[at + Q.ACTOR]!)
      this.wake(at)
    }
    return woken
  }
  private oldest(memory: number, address: number): number {
    const { c } = this
    let best = -1
    for (let i = 0; i < c[C.WAITING]!; i++) {
      const at = WAITERS_AT + i * Q.WORDS
      const state: WaiterState = c[at + Q.STATE]!
      if (state !== WaiterState.SYNC && state !== WaiterState.ASYNC) continue
      if (c[at + Q.MEMORY] !== memory || c[at + Q.ADDRESS] !== address) continue
      if (best < 0 || c[at + Q.ORDER]! < c[best + Q.ORDER]!) best = at
    }
    return best
  }
  private wake(at: number): void {
    const { c } = this
    const actor = c[at + Q.ACTOR]!
    if (c[at + Q.STATE] === WaiterState.ASYNC) {
      c[at + Q.STATE] = WaiterState.NOTIFIED
      return this.poke(actor)
    }
    c[at + Q.STATE] = WaiterState.FREE
    c[ACTORS_AT + actor * A.WORDS + A.STATUS] = Status.RUNNABLE
    c[ACTORS_AT + actor * A.WORDS + A.RESULT] = Result.OK
  }
  /** Something happened that its event loop may care about. */
  poke(actor: number): void {
    const at = ACTORS_AT + actor * A.WORDS + A.STATUS
    if (this.c[at] === Status.IDLE) this.c[at] = Status.RUNNABLE
  }

  // Ends

  /** `terminate()`. The browser stops the Worker some time later, and then its code may go on for so many accesses to tidy up. */
  terminate(actor: number, goesOn = 0): void {
    const { c, t } = this
    const row = ACTORS_AT + actor * A.WORDS
    if (this.statusOf(actor) === Status.DEAD || c[row + A.DYING]) return
    const most = LAST_STEPS[below(c, C.FAULTS, LAST_STEPS.length)]!
    c[row + A.DIES_AT] = Math.min(
      c[row + A.DIES_AT]!,
      c[row + A.STEPS]! + 1 + below(c, C.FAULTS, most),
    )
    t[T.DIES_BY + actor] =
      this.clock + below(c, C.FAULTS, LAST_SLEEP_MS[below(c, C.FAULTS, LAST_SLEEP_MS.length)]!)
    if (goesOn > 0) c[row + A.GOES_ON] = goesOn
    c[row + A.DYING] = 1
    c[C.DYING]!++
  }
  /** It ends by itself, so many accesses from now. */
  doom(actor: number, steps: number): void {
    const { c } = this
    const row = ACTORS_AT + actor * A.WORDS
    c[row + A.DIES_AT] = Math.min(c[row + A.DIES_AT]!, c[row + A.STEPS]! + 1 + steps)
  }
  /** Whether it was told to stop and is not in the middle of a call of the browser itself, which it finishes first. */
  private mayEnd(actor: number): boolean {
    const row = ACTORS_AT + actor * A.WORDS
    return this.c[row + A.DYING] !== 0 && this.c[row + A.INSIDE] === 0
  }
  private endSleepers(): void {
    const { c, t } = this
    for (let actor = 0; actor < this.actors; actor++) {
      const row = ACTORS_AT + actor * A.WORDS
      const status = this.statusOf(actor)
      const sleeps = isWaiting(status) || status === Status.DONE
      if (!this.mayEnd(actor) || !sleeps || t[T.DIES_BY + actor]! > this.clock) continue
      if (status === Status.ASLEEP && c[row + A.GOES_ON] !== 0) this.wakeToEnd(actor)
      else this.bury(actor)
    }
  }
  /** Its wait throws, and if it sleeps while it tidies up, it is gone after this time. */
  private wakeToEnd(actor: number): void {
    const { c, t } = this
    const row = ACTORS_AT + actor * A.WORDS
    this.wakeLate(actor)
    c[row + A.DIES_AT] = c[row + A.STEPS]! + 1
    t[T.DIES_BY + actor] = this.clock + LAST_SLEEP_MS[1]
  }
  /** It is gone: it waits for nothing any more, and whoever waits for its end learns of it. */
  private bury(actor: number): void {
    const { c } = this
    const row = ACTORS_AT + actor * A.WORDS
    c[row + A.STATUS] = Status.DEAD
    this.note(actor, Happened.DIED)
    if (c[row + A.DYING]) c[C.DYING]!--
    c[row + A.DYING] = 0
    if (c[row + A.UNFINISHED]) c[C.UNFINISHED]!--
    c[row + A.UNFINISHED] = 0
    for (let i = 0; i < c[C.WAITING]!; i++)
      if (c[WAITERS_AT + i * Q.WORDS + Q.ACTOR] === actor)
        c[WAITERS_AT + i * Q.WORDS + Q.STATE] = WaiterState.FREE
    for (let other = 0; other < this.actors; other++) this.poke(other)
  }
  /** Set once this actor was ended and may still tidy up. */
  isEnded = false
  /** This actor ends before the access `step`. */
  private endHere(step: number): never {
    const { c, row } = this
    const more = c[row + A.GOES_ON]!
    if (more === 0 || this.isEnded) this.die()
    c[row + A.GOES_ON] = 0
    c[row + A.DIES_AT] = step + more + 1
    this.isEnded = true
    this.endLater()
    this.note(this.me, Happened.CUT_OFF, 1)
    throw new Ended("ended by the browser")
  }
  /** If it sleeps while it tidies up, it is gone after a while. After `terminate` that is settled already. */
  private endLater(): void {
    const { c, t, row, me } = this
    if (c[row + A.DYING]) return
    t[T.DIES_BY + me] = this.clock + LAST_SLEEP_MS[1]
    c[row + A.DYING] = 1
    c[C.DYING]!++
  }
  die(): never {
    this.settle()
    this.bury(this.me)
    this.pass("ended by the browser")
    throw this.over!
  }
  /** The actor's program has returned. */
  end(): void {
    this.settle()
    const { c, row } = this
    c[row + A.STATUS] = Status.DONE
    if (c[row + A.UNFINISHED]) c[C.UNFINISHED]!--
    c[row + A.UNFINISHED] = 0
    this.pass("finished")
  }
  /** Give the turn away for good. */
  private pass(why: string): void {
    const { c, row } = this
    if (c[C.UNFINISHED] === 0) this.finish(End.FINISHED)
    const step = ++c[row + A.STEPS]!
    const next = this.successor(step)
    if (next !== this.usual()) this.record(step, next)
    if (this.statusOf(next) !== Status.RUNNABLE) this.wakeLate(next)
    this.leave(why)
    this.give(next)
  }
  /** An error that nobody handles. The run fails with it, also when this actor ends before its event loop comes to it. */
  report(error: unknown): void {
    const { c } = this
    if (c[C.REPORTED] !== 0) return
    c[C.REPORTED] = 1
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    writeText(c, C.MESSAGE, this.memory.message, text)
  }
  /** The run is over for everybody. */
  finish(how: End): never {
    const { c, me } = this
    c[C.END] = c[C.REPORTED] === 0 ? how : End.THREW
    const over = this.leave("the run is over")
    for (let actor = 0; actor < this.actors; actor++) if (actor !== me) this.give(actor)
    throw over
  }
}

/** For a wake, for something to do, or for its thread to run again. All of them may have a time limit. */
const isWaiting = (status: Status): boolean =>
  status === Status.ASLEEP || status === Status.IDLE || status === Status.PAUSED

export function resetRow(c: Int32Array, t: Float64Array, actor: number): void {
  const row = ACTORS_AT + actor * A.WORDS
  c[row + A.STATUS] = Status.RUNNABLE
  c[row + A.DIES_AT] = NEVER
  t[T.DEADLINE + actor] = Infinity
  t[T.DIES_BY + actor] = Infinity
}
