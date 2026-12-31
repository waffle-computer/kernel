/**
 * Two Workers meet at every step of a call for a lock, or of the `open` of a FIFO. One makes the call and stops before each store
 * and each atomic access. Whenever the lock of the tables is free there, others act. They also act where the call sleeps, and it
 * goes on from there when one of them has woken it. Then all that were woken go on until nobody does, and nobody may sleep whose
 * call would go on now. Whoever was woken must also have been told. Every call must end with what `who-has.ts` allows, and at the
 * end each program must have in the tables what its answers say.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/meeting.ts [CASE...]`
 */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { FdFlag, SignalMode } from "../../../kernel/abi/wire.ts"
import { answerOf, valueOf } from "../../../kernel/core/reply.ts"
import { LockErrno, LockKind, LockMode } from "../../../kernel/tables/file-locks.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { Errno, P, Signal, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { copyOf, restore, tablesOf } from "../compared-tables.ts"
import { broken, makeWorld, newWorker, stopClock, type World } from "../world.ts"
import { auditAdded, Command, FIFO, Flock, makeFifo } from "./added.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { Asleep, Program } from "./program.ts"
import { Rights } from "./programs.ts"
import { childOf } from "./relatives.ts"
import { chooseCore } from "./version.ts"
import { type Ask, Holder, mayAnswer, noteMeetings, wrongAtRest } from "./who-has.ts"

const MOST_STEPS = 5000
const MOST_TURNS = 20
const MOST_WRONG = 5
const LOCKED = "/open/a"
const { READ, WRITE, NONE: UNLOCK } = LockMode
const FLOCK_MODES: Readonly<Record<number, LockMode>> = {
  [Flock.SHARED]: READ,
  [Flock.EXCLUSIVE]: WRITE,
  [Flock.UNLOCK]: UNLOCK,
}
const OF_FILES: ReadonlySet<Command> = new Set([Command.SET_FILE, Command.SET_WAIT_FILE])
const WAITING: ReadonlySet<Command> = new Set([Command.SET_WAIT, Command.SET_WAIT_FILE])
/** What a dispatcher answers after a handler without `SA_RESTART`. */
const RAN = 1
const chosen = coreNamed(process.env.LAB_CORE)
/** The second step of an `open` of a FIFO, as the part beside a program calls it after each wait. */
interface FinishesOpen {
  finish_open(caller: number, closesWithExec: number): bigint
}

/** The signals that end a wait at once. */
const WAKING: ReadonlySet<Signal> = new Set([Signal.INT, Signal.KILL])

/** Whether the tables show what a signal to a program that lives has to change. */
function hasArrived({ kernel }: World, slot: number, number: Signal): boolean {
  if (number === Signal.KILL) return kernel.proc(slot, P.Kill) === number
  if (number === Signal.STOP) return kernel.isStopped(slot)
  if (number === Signal.CONT) return !kernel.isStopped(slot)
  const waiting = kernel.proc(slot, P.Pending) | kernel.proc(slot, P.Shared)
  return (waiting & (1 << number)) !== 0
}

class Side {
  readonly world: World
  readonly program: Program
  readonly holder: Holder
  onStep: () => void = () => {}
  /** Its call would sleep. Answers whether it goes on at once, because somebody has woken it meanwhile. */
  onSleep: () => boolean = () => false
  readonly told = new Set<number>()
  asleep: { seen: number; before: number } | undefined
  /** How the call that sleeps goes on when nothing is left of it but what the tables say. */
  last: { readonly ask: Ask; readonly call: () => number | undefined } | undefined
  /** The descriptor that its last `open` gave. */
  opened: number | undefined
  /** How many of its acts took place, each with an answer that it may give. */
  acts = 0
  /** How many signals with a handler it was sent, and how often the handler ran. */
  sent = 0
  handled = 0
  /** All answers that its calls ever gave. */
  readonly answers = new Set<number>()
  /** Everybody who takes part. */
  all: readonly Holder[] = []
  constructor(
    readonly name: string,
    readonly worker: number,
    readonly task: Task,
    base: World,
  ) {
    const { kernel, at, tasks } = base
    this.world = newWorker(kernel.memory, at, worker, tasks, () => this.onStep())
    this.world.seat.proc = task
    this.world.kernel.onWake = (slot) => void this.told.add(slot)
    this.holder = new Holder(name, this.world.kernel, task)
    this.program = new Program({ world: this.world, task } as unknown as Hand)
    this.program.onPark = () => {
      const { kernel } = this.world
      if (this.isWoken(kernel.parkedAt)) return
      this.asleep = { seen: kernel.proc(task.slot, P.Wake), before: this.bell }
      this.holder.waits()
      if (!this.onSleep()) throw new Asleep("it sleeps")
      this.asleep = undefined
    }
    this.program.place.seat.dispatch = () => {
      const claimed = this.world.signals.claimSignal(task.slot)
      // No other signal of a meeting has a handler.
      if (claimed !== Signal.INT) throw new Error(`the handler gets signal ${claimed}`)
      this.handled++
      return RAN
    }
  }
  get hasLeft(): boolean {
    return this.holder.has.hasLeft
  }
  get bell(): number {
    return this.world.kernel.words[WORKER_BASE + this.worker * W.WORDS + W.Wake]!
  }
  get hasBit(): boolean {
    const { slot } = this.task
    const word = WORKER_BASE + this.worker * W.WORDS + W.Woken + (slot >>> 5)
    return (this.world.kernel.words[word]! & (1 << (slot % 32))) !== 0
  }
  /** Whether its word has another number than this, and nobody has stopped its process. */
  isWoken(seen: number): boolean {
    const { kernel } = this.world
    const { slot } = this.task
    return kernel.proc(slot, P.Wake) !== seen && !kernel.isStopped(slot)
  }
  /** What the next run begins with. Its tables are put back apart from this. */
  keep(): () => void {
    const { asleep, last, opened } = this
    const putBack = this.holder.keep()
    return () => {
      Object.assign(this, { asleep, last, opened, sent: 0, handled: 0 })
      putBack()
      this.told.clear()
      this.onStep = () => {}
      this.onSleep = () => false
    }
  }
  /** The whole of an `open` can't be made again while it waits, so it goes on with `next`. */
  does(ask: Ask, call: () => number | undefined, next = call): void {
    if (this.hasLeft) return
    this.holder.asks(ask)
    this.last = { ask, call: next }
    this.calls(ask, call)
  }
  /** It was woken, or looks once more. */
  again(): number | undefined {
    const { ask, call } = this.last!
    return this.calls(ask, call)
  }
  private calls(ask: Ask, call: () => number | undefined): number | undefined {
    const { handled } = this
    this.asleep = undefined
    const answer = this.answerOf(call)
    noteMeetings(this.all)
    if (answer !== undefined) this.takes(ask, answer, this.handled > handled)
    else if (!this.hasLeft && !this.asleep) throw new Error(`${this.name} gets no answer`)
    this.acts++
    return answer
  }
  private takes(ask: Ask, answer: number, hasHandled: boolean): void {
    if (!mayAnswer(this.holder, ask, answer, this.all, hasHandled))
      throw new Error(`the call of ${this.name} ends with ${answer}`)
    this.answers.add(answer)
    this.holder.gets(ask, answer, this.opened)
  }
  private answerOf(call: () => number | undefined): number | undefined {
    const { has } = this.holder
    // One call can run inside another one of the same program.
    const { isCalling } = has
    has.isCalling = true
    try {
      return call()
    } catch (error) {
      if (error !== LEAVE) throw error
      if (this.world.kernel.proc(this.task.slot, P.Kill) === 0)
        throw new Error(`${this.name} leaves, and nobody has killed it`)
      this.leaves()
      return undefined
    } finally {
      has.isCalling = isCalling
    }
  }
  private leaves(): void {
    this.asleep = undefined
    this.holder.has.isCalling = true
    this.world.processes.end(this.task.slot, 0)
    this.holder.has.isCalling = false
    this.holder.ends()
  }
  ends(): void {
    if (this.hasLeft) return
    this.leaves()
    this.acts++
  }
  closes(): void {
    if (this.hasLeft) return
    const want = this.holder.has.descriptor === undefined ? Errno.BADF : 0
    const answer = this.world.five.close(0)
    if (answer !== want) throw new Error(`the close of ${this.name} ends with ${answer}`)
    if (answer === 0) this.holder.closes()
    this.acts++
  }
  /** Sends a signal, and looks at once whether it arrived: a later act may wake the same program. */
  signals(to: Side, number: Signal): void {
    const { kernel, signals } = this.world
    const { slot, pid } = to.task
    const before = kernel.proc(slot, P.Wake)
    const mustWake = to.asleep !== undefined && WAKING.has(number)
    signals.kill(pid, number)
    if (number === Signal.INT) to.sent++
    if (!to.hasLeft && !hasArrived(this.world, slot, number))
      throw new Error(`signal ${number} did not arrive`)
    if (mustWake && kernel.proc(slot, P.Wake) === before)
      throw new Error(`signal ${number} woke nobody`)
    this.acts++
  }
  opens(rights: Rights, flags: number): number | undefined {
    const answer = this.program.open(FIFO, rights, flags)
    this.opened = this.program.opened
    if (answer !== undefined && (answer === 0) !== (this.opened !== undefined))
      throw new Error(`an open ends with ${answer} and the descriptor ${this.opened}`)
    return answer
  }
  /**
   * What the `open` of a FIFO does after a wait. `undefined` when it has met nobody yet, and waits on. This is only for those that
   * slept where they could not go on from. No signal is for them, because here is no handler.
   */
  finishesOpen(): number | undefined {
    const { kernel } = this.world
    const { slot } = this.task
    if (kernel.deliverable(slot)) throw new Error(`no handler runs in the open of ${this.name}`)
    const { core } = kernel
    if (!core) throw new Error("only Rust opens a FIFO in two steps")
    const reply = (core.kernel as unknown as FinishesOpen).finish_open(core.caller(slot), 0)
    const answer = answerOf(reply)
    if (answer === BLOCK) {
      this.asleep = { seen: valueOf(reply) | 0, before: this.bell }
      return undefined
    }
    if (answer !== 0) throw new Error(`the open that waited ends with ${answer}`)
    kernel.releaseFiles(slot)
    this.opened = valueOf(reply)
    return answer
  }
}
type Who = "one" | "two" | "three" | "four"
type Sides = Readonly<Record<Who, Side>>
type Act = (sides: Sides) => unknown
interface Meeting {
  readonly before?: Act
  readonly outer: Act
  readonly inner: readonly Act[]
  /** What must hold when everything is at rest. */
  readonly after?: (sides: Sides) => string | undefined
  /** In some order a call has to end with this. */
  readonly sees?: Errno | LockErrno
  readonly fifo?: boolean
}
const flock =
  (who: Who, operation: number): Act =>
  (sides) => {
    const mode = FLOCK_MODES[operation & ~Flock.NONBLOCK]!
    const waits = mode !== UNLOCK && (operation & Flock.NONBLOCK) === 0
    const ask = { kind: LockKind.FLOCK, mode, start: 0, length: 0, waits }
    sides[who].does(ask, () => sides[who].program.flock(0, operation))
  }
const lock =
  (who: Who, command: Command, mode: LockMode, start = 0, length = 1): Act =>
  (sides) => {
    const kind = OF_FILES.has(command) ? LockKind.FILE : LockKind.PROCESS
    const waits = mode !== UNLOCK && WAITING.has(command)
    const ask = { kind, mode, start, length, waits }
    sides[who].does(ask, () => sides[who].program.lock(0, command, mode, start, length))
  }
const open =
  (who: Who, rights: Rights, flags = 0): Act =>
  (sides) => {
    const side = sides[who]
    const ask = { rights, waits: flags !== FdFlag.NONBLOCK }
    side.does(
      ask,
      () => side.opens(rights, flags),
      () => side.finishesOpen(),
    )
  }
const close =
  (who: Who): Act =>
  (sides) =>
    sides[who].closes()
const ends =
  (who: Who): Act =>
  (sides) =>
    sides[who].ends()
const signal =
  (to: Who, number: Signal, by: Who = "two"): Act =>
  (sides) =>
    sides[by].signals(sides[to], number)
const both =
  (...acts: readonly Act[]): Act =>
  (sides) => {
    for (const act of acts) act(sides)
  }
const { EXCLUSIVE, SHARED, UNLOCK: OFF, NONBLOCK } = Flock
const [TRY, WAIT, WAIT_FILE, SET_FILE] = [
  Command.SET,
  Command.SET_WAIT,
  Command.SET_WAIT_FILE,
  Command.SET_FILE,
]
const notAll =
  (...who: readonly Who[]) =>
  (sides: Sides): string | undefined =>
    who.every((each) => sides[each].asleep)
      ? `${who.join(" and ")} wait for each other for good`
      : undefined

const holds = flock("two", EXCLUSIVE)
const has = lock("two", TRY, WRITE, 0, 10)
const meetings: Readonly<Record<string, Meeting>> = {
  "flock, and an unlock": {
    before: holds,
    outer: flock("one", EXCLUSIVE),
    inner: [flock("two", OFF)],
  },
  "unlock, and a flock": {
    before: holds,
    outer: flock("two", OFF),
    inner: [flock("one", EXCLUSIVE), flock("three", EXCLUSIVE)],
  },
  "flock, and a downgrade": {
    before: holds,
    outer: flock("one", SHARED),
    inner: [flock("two", SHARED), flock("three", SHARED)],
  },
  "flock, and a close": {
    before: holds,
    outer: flock("one", EXCLUSIVE),
    inner: [close("two"), flock("three", EXCLUSIVE)],
  },
  "flock, and the end": {
    before: holds,
    outer: flock("one", EXCLUSIVE),
    inner: [ends("two"), flock("three", EXCLUSIVE)],
  },
  "the end, and two flocks": {
    before: holds,
    outer: ends("two"),
    inner: [flock("one", EXCLUSIVE), flock("three", EXCLUSIVE)],
  },
  "an unlock with two asleep": {
    before: both(holds, flock("one", EXCLUSIVE), flock("three", SHARED)),
    outer: flock("two", OFF),
    inner: [flock("two", EXCLUSIVE | NONBLOCK), flock("two", OFF)],
  },
  "two that share want more": {
    before: both(flock("one", SHARED), flock("two", SHARED)),
    outer: flock("one", EXCLUSIVE),
    inner: [flock("two", EXCLUSIVE)],
    after: notAll("one", "two"),
  },
  "flock, and a signal": {
    before: holds,
    outer: flock("one", EXCLUSIVE),
    inner: [signal("one", Signal.INT), flock("two", OFF)],
    sees: Errno.INTR,
  },
  "flock, and it is killed": {
    before: holds,
    outer: flock("one", EXCLUSIVE),
    inner: [signal("one", Signal.KILL), flock("two", OFF)],
  },
  "flock, and a stop, an unlock and going on": {
    before: holds,
    outer: flock("one", EXCLUSIVE),
    inner: [signal("one", Signal.STOP), flock("two", OFF), signal("one", Signal.CONT)],
  },
  "bytes, and an unlock of a part": {
    before: has,
    outer: lock("one", WAIT, WRITE, 5, 1),
    inner: [lock("two", TRY, UNLOCK, 5, 1), lock("two", TRY, UNLOCK, 0, 1)],
  },
  "bytes, and a cut that does not help, and one that does": {
    before: has,
    outer: lock("one", WAIT, WRITE, 5, 1),
    inner: [lock("two", TRY, UNLOCK, 2, 1), lock("two", TRY, UNLOCK, 5, 5)],
  },
  "bytes to read, and a change to read": {
    before: has,
    outer: lock("one", WAIT, READ, 5, 1),
    inner: [lock("two", TRY, READ, 4, 3), lock("three", TRY, READ, 5, 1)],
  },
  "bytes, and a close": {
    before: has,
    outer: lock("one", WAIT, WRITE, 5, 1),
    inner: [close("two"), lock("three", WAIT, WRITE, 5, 1)],
  },
  "bytes, and the end": {
    before: has,
    outer: lock("one", WAIT, WRITE, 5, 1),
    inner: [ends("two"), lock("three", WAIT, WRITE, 5, 1)],
  },
  "bytes, and one that waits before is killed": {
    before: both(has, lock("three", WAIT, WRITE, 5, 1)),
    outer: lock("two", TRY, UNLOCK, 0, 0),
    inner: [signal("three", Signal.KILL), lock("one", WAIT, WRITE, 5, 1)],
  },
  "two that would wait for each other": {
    before: both(lock("one", TRY, WRITE, 0), lock("two", TRY, WRITE, 1)),
    outer: lock("one", WAIT, WRITE, 1),
    inner: [lock("two", WAIT, WRITE, 0)],
    after: notAll("one", "two"),
    sees: LockErrno.DEADLK,
  },
  "three in a ring": {
    before: both(
      lock("one", TRY, WRITE, 0),
      lock("two", TRY, WRITE, 1),
      lock("three", TRY, WRITE, 2),
    ),
    outer: lock("one", WAIT, WRITE, 1),
    inner: [lock("two", WAIT, WRITE, 2), lock("three", WAIT, WRITE, 0)],
    after: notAll("one", "two", "three"),
    sees: LockErrno.DEADLK,
  },
  "a ring that closes with a wake in between": {
    before: both(
      lock("one", TRY, WRITE, 0),
      lock("two", TRY, WRITE, 1),
      lock("three", TRY, WRITE, 2, 5),
      lock("one", WAIT, WRITE, 1, 2),
    ),
    outer: lock("three", TRY, UNLOCK, 2, 5),
    inner: [lock("two", WAIT, WRITE, 0), lock("three", WAIT, WRITE, 1)],
    after: notAll("one", "two"),
    sees: LockErrno.DEADLK,
  },
  "bytes of an open file, and an unlock": {
    before: lock("two", SET_FILE, WRITE, 0, 10),
    outer: lock("one", WAIT_FILE, WRITE, 5, 1),
    inner: [lock("two", SET_FILE, UNLOCK, 5, 1)],
  },
  "a FIFO to read, and to write": {
    fifo: true,
    outer: open("one", Rights.READ),
    inner: [open("two", Rights.WRITE), close("two")],
  },
  "a FIFO to write, and to read": {
    fifo: true,
    outer: open("one", Rights.WRITE),
    inner: [open("two", Rights.READ), close("two")],
  },
  "a FIFO to write while one waits to read": {
    fifo: true,
    before: open("one", Rights.READ),
    outer: open("two", Rights.WRITE),
    inner: [open("three", Rights.READ), open("four", Rights.WRITE)],
  },
  "a FIFO to write without waiting while one waits to read": {
    fifo: true,
    before: open("one", Rights.READ),
    outer: open("two", Rights.WRITE, FdFlag.NONBLOCK),
    inner: [open("three", Rights.READ)],
  },
  "a FIFO for both while two wait": {
    fifo: true,
    before: open("one", Rights.READ),
    outer: open("two", Rights.BOTH),
    inner: [open("three", Rights.WRITE)],
  },
  "a FIFO to read, and another reader, and its end": {
    fifo: true,
    outer: open("one", Rights.READ),
    inner: [open("three", Rights.READ), ends("three"), open("two", Rights.WRITE)],
  },
  "a FIFO to read, and the writer opens and ends": {
    fifo: true,
    outer: open("one", Rights.READ),
    inner: [open("two", Rights.WRITE), ends("two")],
  },
  "a FIFO to read, and it is killed": {
    fifo: true,
    outer: open("one", Rights.READ),
    inner: [signal("one", Signal.KILL), open("two", Rights.WRITE, FdFlag.NONBLOCK)],
  },
  "a FIFO to read, and a signal": {
    fifo: true,
    outer: open("one", Rights.READ),
    inner: [signal("one", Signal.INT), open("two", Rights.WRITE)],
    sees: Errno.INTR,
  },
}
function sidesOf(isFifo: boolean): { base: World; sides: Sides } {
  const base = makeWorld(false)
  const h = { world: base, task: base.tasks[0]! } as unknown as Hand
  if (isFifo) makeFifo(base)
  const place = (name: Who, worker: number): Side => {
    const side = new Side(name, worker, childOf(h, h.task, worker), base)
    if (!isFifo && side.program.open(LOCKED, Rights.BOTH) !== 0) throw new Error("open")
    if (!isFifo) side.holder.has.descriptor = 0
    side.world.by.setSignal(side.task, Signal.INT, SignalMode.HANDLE)
    return side
  }
  const sides = {
    one: place("one", 1),
    two: place("two", 2),
    three: place("three", 3),
    four: place("four", 4),
  }
  const all = Object.values(sides).map(({ holder }) => holder)
  for (const side of Object.values(sides)) side.all = all
  return { base, sides }
}

/** The note of a side that sleeps, as long as nobody stopped its process. */
const noteOf = ({ asleep, task, world }: Side): Side["asleep"] =>
  world.kernel.isStopped(task.slot) ? undefined : asleep

/** The word of a sleeper moved, so its Worker must have been told. */
function checkTold(f: Findings, name: string, side: Side): void {
  const isTold = side.told.has(side.task.slot) || (side.hasBit && side.bell !== side.asleep!.before)
  f.isTrue(`${name}: the word of ${side.name} moved, and its Worker was not told`, isTold)
}

/** Lets a side go on when its word moved. Answers whether it did something that may wake others. */
function goesOn(f: Findings, name: string, side: Side): boolean {
  const { task, world } = side
  const asleep = noteOf(side)
  if (!asleep || !side.isWoken(asleep.seen)) return false
  checkTold(f, name, side)
  if (world.kernel.proc(task.slot, P.Kill) !== 0) side.ends()
  else side.again()
  return true
}

/** A side that still sleeps must have a reason to. */
function mayRest(f: Findings, name: string, side: Side): void {
  const { name: who, task, world } = side
  if (side.hasLeft) return
  const isPending = hasArrived(world, task.slot, Signal.INT)
  f.equal(`${name}: ${who} has a signal left`, isPending, side.sent > side.handled)
  if (!noteOf(side)) return
  f.isTrue(`${name}: ${who} has to end and sleeps`, world.kernel.proc(task.slot, P.Kill) === 0)
  f.equal(`${name}: ${who} sleeps, though its call would go on with`, side.again(), undefined)
}

function judge(f: Findings, name: string, sides: Sides, after: Meeting["after"]): void {
  const all = Object.values(sides)
  let isMoving = true
  for (let turn = 0; isMoving; turn++) {
    if (turn === MOST_TURNS) return f.isTrue(`${name}: it never comes to rest`, false)
    isMoving = false
    for (const side of all) isMoving = goesOn(f, name, side) || isMoving
  }
  const wrong = after?.(sides)
  if (wrong) f.isTrue(`${name}: ${wrong}`, false)
  for (const line of wrongAtRest(all.map(({ holder }) => holder))) f.wrong.push(`${name}: ${line}`)
  for (const side of all) mayRest(f, name, side)
}

/** One order: the acts take place at these steps of the call, or where it sleeps, or after it. */
class Order {
  private step = 0
  private next = 0
  private isInside = false
  /** Whether the last of the steps came while the call ran. */
  isReached = false
  constructor(
    private readonly f: Findings,
    private readonly name: string,
    private readonly sides: Sides,
    private readonly meeting: Meeting,
    private readonly steps: readonly number[],
    /** Which of the acts took place in the middle of a call. */
    private readonly between: Set<number>,
    private readonly isLocked: () => boolean,
  ) {}
  private get all(): readonly Side[] {
    return Object.values(this.sides)
  }
  private acts(): number {
    return this.all.reduce((sum, { acts }) => sum + acts, 0)
  }
  private act(act: Act): boolean {
    const holders = this.all.map(({ holder }) => holder)
    const before = this.acts()
    noteMeetings(holders)
    act(this.sides)
    noteMeetings(holders)
    return this.acts() > before
  }
  private readonly onStep = (): void => {
    const { next, steps } = this
    if (this.isInside) return
    this.step++
    if (next >= steps.length || this.step < steps[next]! || this.isLocked()) return
    this.isInside = true
    this.next++
    if (this.act(this.meeting.inner[next]!)) this.between.add(next)
    this.isInside = false
    this.isReached = this.next === steps.length
  }
  /** While the call sleeps the others go on, until one of them has woken it or nobody does anything more. */
  private readonly onSleep = (side: Side): boolean => {
    if (this.isInside) return false
    const { seen } = side.asleep!
    this.isInside = true
    while (!side.isWoken(seen) && this.goesOnBeside(side));
    this.isInside = false
    if (!side.isWoken(seen)) return false
    checkTold(this.f, this.name, side)
    return true
  }
  private goesOnBeside(sleeper: Side): boolean {
    const act = this.meeting.inner[this.next]
    if (act) {
      this.next++
      this.act(act)
      return true
    }
    return this.all.some((side) => side !== sleeper && goesOn(this.f, this.name, side))
  }
  run(): void {
    const { meeting, sides } = this
    for (const side of this.all) {
      side.onStep = this.onStep
      side.onSleep = () => this.onSleep(side)
    }
    this.act(meeting.outer)
    for (const side of this.all) {
      side.onStep = () => {}
      side.onSleep = () => false
    }
    for (const act of meeting.inner.slice(this.next)) this.act(act)
    judge(this.f, this.name, sides, meeting.after)
  }
}

function meet(f: Findings, name: string, meeting: Meeting): string {
  const { base, sides } = sidesOf(meeting.fifo === true)
  const all = Object.values(sides)
  meeting.before?.(sides)
  const putBack = all.map((side) => side.keep())
  const live = tablesOf(base)
  const start = copyOf(live)
  const lockWord = base.at.base + Head.LOCK
  const isLocked = (): boolean => base.words[lockWord] !== 0
  const between = new Set<number>()
  let runs = 0
  const run = (steps: readonly number[]): boolean => {
    restore(live, start)
    for (const back of putBack) back()
    runs++
    const at = `${name}, at ${steps.join(" and ")}`
    const order = new Order(f, at, sides, meeting, steps, between, isLocked)
    try {
      order.run()
    } catch (error) {
      f.wrong.push(`${at}: ${error}`)
      return false
    }
    const wrong = broken(base).concat(auditAdded(base.kernel))
    if (wrong.length > 0) f.wrong.push(`${at}: ${wrong[0]}`)
    return order.isReached && f.wrong.length < MOST_WRONG
  }
  /** The second act comes at each step after the first one. */
  const runAll = (first: number): void => {
    for (let second = first; second < MOST_STEPS; second++) if (!run([first, second])) return
  }
  for (let first = 1; first < MOST_STEPS; first++) {
    const isReached = run([first])
    if (f.wrong.length > 0) break
    // The last time the first act came where the call slept, and the second one still has to come at each step behind that.
    if (meeting.inner.length > 1) runAll(first)
    if (!isReached) break
  }
  // Two acts at most are placed between the steps. A third one always follows.
  if (chosen === Core.CHECKED)
    f.equal(`${name}: acts in the middle`, between.size, Math.min(meeting.inner.length, 2))
  const { sees } = meeting
  if (sees !== undefined)
    f.isTrue(
      `${name}: no call ended with ${sees}`,
      all.some(({ answers }) => answers.has(sees)),
    )
  return `${runs} orders`
}
const cases: Readonly<Record<string, Case>> = Object.fromEntries(
  Object.entries(meetings).map(([name, meeting]) => [
    name,
    (f: Findings) => console.log(`   ${name}: ${meet(f, name, meeting)}`),
  ]),
)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, (name) => chosen === Core.TYPESCRIPT && meetings[name]!.fifo === true)
