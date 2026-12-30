/**
 * Two Workers meet at every step of a call for a lock, or of the `open` of a FIFO. One makes the call and stops before each store
 * and each atomic access. Whenever the lock of the tables is free there, others act. Then all that were woken go on until nobody
 * does, and nobody may sleep whose call would go on now. Whoever was woken must also have been told.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/meeting.ts [CASE...]`
 */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { FdFlag, SignalMode } from "../../../kernel/abi/wire.ts"
import { answerOf, valueOf } from "../../../kernel/core/reply.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { Errno, P, Signal, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { copyOf, restore, tablesOf } from "../compared-tables.ts"
import { broken, makeWorld, newWorker, stopClock, type World } from "../world.ts"
import { auditAdded, Command, FIFO, Flock, makeFifo } from "./added.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { childOf } from "./relatives.ts"
import { Asleep, Program } from "./program.ts"
import { Rights } from "./programs.ts"
import { chooseCore } from "./version.ts"

const MOST_STEPS = 5000
const MOST_TURNS = 20
const LOCKED = "/open/a"
const { READ, WRITE, NONE: UNLOCK } = LockMode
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
  onStep: () => void = () => {}
  readonly told = new Set<number>()
  asleep: { seen: number; before: number } | undefined
  /** The call that sleeps, and what became of the last one that slept. */
  last: (() => number | undefined) | undefined
  answer: number | undefined
  hasLeft = false
  /** How many of its acts took place. */
  acts = 0
  /** What it opened the FIFO for, or tried to. */
  opens: Rights | undefined
  constructor(
    readonly worker: number,
    readonly task: Task,
    base: World,
  ) {
    const { kernel, at, tasks } = base
    this.world = newWorker(kernel.memory, at, worker, tasks, () => this.onStep())
    this.world.seat.proc = task
    this.world.kernel.onWake = (slot) => void this.told.add(slot)
    this.program = new Program({ world: this.world, task } as unknown as Hand)
    this.program.onPark = () => {
      const { kernel } = this.world
      const now = kernel.proc(task.slot, P.Wake)
      if (now !== kernel.parkedAt && !kernel.isStopped(task.slot)) return
      this.asleep = { seen: now, before: this.bell }
      throw new Asleep("it sleeps")
    }
    this.program.place.seat.dispatch = () => {
      const claimed = this.world.signals.claimSignal(task.slot)
      // No other signal of a meeting has a handler.
      if (claimed !== Signal.INT) throw new Error(`the handler gets signal ${claimed}`)
      return 1
    }
  }
  get bell(): number {
    return this.world.kernel.words[WORKER_BASE + this.worker * W.WORDS + W.Wake]!
  }
  get hasBit(): boolean {
    const { slot } = this.task
    const word = WORKER_BASE + this.worker * W.WORDS + W.Woken + (slot >>> 5)
    return (this.world.kernel.words[word]! & (1 << (slot % 32))) !== 0
  }
  /** The whole of an `open` can't be made again while it waits, so it goes on with `next`. */
  does(call: () => number | undefined, next = call): number | undefined {
    if (this.hasLeft) return undefined
    this.acts++
    this.asleep = undefined
    this.last = next
    try {
      this.answer = call()
    } catch (error) {
      if (error !== LEAVE) throw error
      this.hasLeft = true
      this.asleep = undefined
      this.world.processes.end(this.task.slot, 0)
      this.answer = undefined
    }
    return this.answer
  }
  ends(): void {
    if (this.hasLeft) return
    this.acts++
    this.hasLeft = true
    this.asleep = undefined
    this.world.processes.end(this.task.slot, 0)
  }
  closes(): void {
    if (this.hasLeft) return
    this.acts++
    this.world.five.close(0)
  }
  /** Sends a signal, and looks at once whether it arrived: a later act may wake the same program. */
  signals(to: Side, number: Signal): void {
    const { kernel, signals } = this.world
    const { slot, pid } = to.task
    const before = kernel.proc(slot, P.Wake)
    const mustWake = to.asleep !== undefined && WAKING.has(number)
    signals.kill(pid, number)
    this.acts++
    if (!to.hasLeft && !hasArrived(this.world, slot, number))
      throw new Error(`signal ${number} did not arrive`)
    if (mustWake && kernel.proc(slot, P.Wake) === before)
      throw new Error(`signal ${number} woke nobody`)
  }
  /** What the `open` of a FIFO does after a wait. `undefined` when it has met nobody yet, and waits on. */
  finishesOpen(): number | undefined {
    const { kernel } = this.world
    const { slot } = this.task
    // Its handler ends the call before that looks again.
    if (kernel.deliverable(slot)) return Errno.INTR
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
  readonly fifo?: boolean
}
const flock =
  (who: Who, operation: number): Act =>
  (sides) =>
    sides[who].does(() => sides[who].program.flock(0, operation))
const lock =
  (who: Who, command: Command, mode: LockMode, start = 0, length = 1): Act =>
  (sides) =>
    sides[who].does(() => sides[who].program.lock(0, command, mode, start, length))
/** An `open` that may wait ends well only once somebody has opened the other end. */
function meets(sides: Sides, rights: Rights, answer: number | undefined): number | undefined {
  if (answer !== 0) return answer
  const other = rights === Rights.READ ? Rights.WRITE : Rights.READ
  const hasMet = Object.values(sides).some(({ opens }) => opens === other || opens === Rights.BOTH)
  if (!hasMet) throw new Error("an open of a FIFO ends, and nobody has the other end")
  return answer
}
const open =
  (who: Who, rights: Rights, flags = 0): Act =>
  (sides) => {
    const side = sides[who]
    side.opens = rights
    const judged = (answer: number | undefined): number | undefined =>
      flags === FdFlag.NONBLOCK ? answer : meets(sides, rights, answer)
    side.does(
      () => judged(side.program.open(FIFO, rights, flags)),
      () => judged(side.finishesOpen()),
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
  },
}
function sidesOf(isFifo: boolean): { base: World; sides: Sides } {
  const base = makeWorld(false)
  const h = { world: base, task: base.tasks[0]! } as unknown as Hand
  if (isFifo) makeFifo(base)
  const place = (worker: number): Side => {
    const side = new Side(worker, childOf(h, h.task, worker), base)
    if (!isFifo && side.program.open(LOCKED, Rights.BOTH) !== 0) throw new Error("open")
    side.world.by.setSignal(side.task, Signal.INT, SignalMode.HANDLE)
    return side
  }
  return { base, sides: { one: place(1), two: place(2), three: place(3), four: place(4) } }
}

/** The note of a side that sleeps, as long as nobody stopped its process. */
const noteOf = ({ asleep, task, world }: Side): Side["asleep"] =>
  world.kernel.isStopped(task.slot) ? undefined : asleep

/** Lets a side go on when its word moved. Answers whether it did something that may wake others. */
function goesOn(f: Findings, name: string, who: string, side: Side): boolean {
  const { task, world } = side
  const asleep = noteOf(side)
  if (!asleep || world.kernel.proc(task.slot, P.Wake) === asleep.seen) return false
  const isTold = side.told.has(task.slot) || (side.hasBit && side.bell !== asleep.before)
  f.isTrue(`${name}: the word of ${who} moved, and its Worker was not told`, isTold)
  if (world.kernel.proc(task.slot, P.Kill) !== 0) {
    side.ends()
    return true
  }
  side.does(side.last!)
  return true
}

/** A side that still sleeps must have a reason to. */
function mayRest(f: Findings, name: string, who: string, side: Side): void {
  const { task, world } = side
  if (!noteOf(side)) return
  f.isTrue(`${name}: ${who} has to end and sleeps`, world.kernel.proc(task.slot, P.Kill) === 0)
  const answer = side.does(side.last!)
  f.equal(`${name}: ${who} sleeps, though its call would go on with`, answer, undefined)
}

function judge(f: Findings, name: string, sides: Sides, after: Meeting["after"]): void {
  const all = Object.entries(sides)
  let isMoving = true
  for (let turn = 0; isMoving; turn++) {
    if (turn === MOST_TURNS) return f.isTrue(`${name}: it never comes to rest`, false)
    isMoving = false
    for (const [who, side] of all) isMoving = goesOn(f, name, who, side) || isMoving
  }
  const wrong = after?.(sides)
  if (wrong) f.isTrue(`${name}: ${wrong}`, false)
  for (const [who, side] of all) mayRest(f, name, who, side)
}
function meet(
  f: Findings,
  name: string,
  { before, outer, inner, after, fifo = false }: Meeting,
): string {
  const { base, sides } = sidesOf(fifo)
  const all = Object.values(sides)
  before?.(sides)
  const kept = all.map(({ asleep, last, opens }) => ({ asleep, last, opens }))
  const live = tablesOf(base)
  const start = copyOf(live)
  const lockWord = base.at.base + Head.LOCK
  const { words } = base
  let runs = 0
  const actsOf = (): number => all.reduce((sum, { acts }) => sum + acts, 0)
  /** Which of the acts took place in the middle of the call. */
  const between = new Set<number>()
  const run = (steps: readonly number[]): boolean => {
    restore(live, start)
    all.forEach((side, i) => {
      Object.assign(side, kept[i])
      side.told.clear()
      side.hasLeft = false
      side.onStep = () => {}
    })
    let [step, next, isInside] = [0, 0, false]
    const onStep = (): void => {
      if (isInside) return
      step++
      if (next >= steps.length || step < steps[next]! || words[lockWord] !== 0) return
      isInside = true
      const before = actsOf()
      inner[next++]!(sides)
      isInside = false
      if (actsOf() > before) between.add(next - 1)
    }
    for (const side of all) side.onStep = onStep
    outer(sides)
    for (const side of all) side.onStep = () => {}
    const isReached = next === steps.length
    while (next < inner.length) inner[next++]!(sides)
    judge(f, `${name}, at ${steps.join(" and ")}`, sides, after)
    const wrong = broken(base).concat(auditAdded(base.kernel))
    if (wrong.length > 0) f.wrong.push(`${name}, at ${steps.join(" and ")}: ${wrong[0]}`)
    runs++
    return isReached
  }
  for (let first = 1; first < MOST_STEPS && f.wrong.length < 5; first++) {
    if (!run([first])) break
    if (inner.length < 2) continue
    for (let second = first; second < MOST_STEPS && f.wrong.length < 5; second++)
      if (!run([first, second])) break
  }
  // Two acts at most are placed between the steps. A third one always follows the call.
  if (chosen === Core.CHECKED)
    f.equal(`${name}: acts in the middle`, between.size, Math.min(inner.length, 2))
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
