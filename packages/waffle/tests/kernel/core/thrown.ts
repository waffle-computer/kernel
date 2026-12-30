/**
 * Calls that an exception ends. One of the program itself, such as `siglongjmp` throws, leaves a long `write` out of a signal
 * handler, and the thread goes on: its next calls must not go on in the open file of that one, and not behind what it had moved.
 * Any other, such as that of a full stack, ends the program, and the next one of the Worker finds nothing of it. In a process of
 * its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/thrown.ts [CASE...]`.
 */
import { handlesOf } from "../audit/handles.ts"
import { endProcess } from "../processes.ts"
import { comparisonFiles } from "../in-typescript.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { abandonCall } from "../../../../../lab/combined/core/stops.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { FdFlag, SignalMode } from "../../../kernel/abi/wire.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { PAGE_ITSELF } from "../../../kernel/core/page.ts"
import { BrokenWord } from "../../../kernel/core/shared-numbers.ts"
import { truncatePath } from "../../../kernel/core-ts/combined/more-calls.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { brokenTable } from "../../../kernel/page/own/broken-table.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import { DentryField as D, Head } from "../../../kernel/tables/store.ts"
import {
  Access,
  Errno,
  G,
  P,
  ProcState,
  Signal,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import type { WorkerCalls } from "../../../kernel/worker/task/binding.ts"
import type { CombinedCalls } from "../core.ts"
import { Over } from "../../../kernel/tables/apps.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import {
  answering,
  AT_CWD,
  keepProgram,
  newWorker,
  OTHER,
  stopClock,
  WORKER,
  type World,
} from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { TimedCore } from "./checked.ts"
import { FileRows } from "./file-rows.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { makeTerminal, openSide, pageSide } from "./page-terminals.ts"
import { coreOf } from "./page-world.ts"
import { BUFFER, isLeft, JUMP, Program } from "./program.ts"
import { makeFarApart } from "./programs.ts"
import { childOf, secondThread, thread } from "./relatives.ts"
import { inet } from "./socket-steps.ts"
import { kept, keptToo, Talker } from "./talker.ts"
import { chooseCore } from "./version.ts"

/** More than one step of the module. */
const LONG = 16384
const PIPE_BYTES = 65536
/** What is free in the pipe when a write of `LONG` begins, so that it has to wait in the middle. */
const ROOM = 9000
/** Fits into one step of the module, but goes out in parts when the pipe has only `LITTLE` room. */
const PARTED = 6000
const LITTLE = 3000
/** So much is in the pipe when a program breaks down. */
const FILLED = 40_000
const [OWN, THIRD] = [0x41, 0x7a]
const chosen = coreNamed(process.env.LAB_CORE)

const { set } = Uint8Array.prototype
/** Calls `act` before the second copy of much from now on. A call in Rust makes it between two of its steps, without the lock. */
function atSecondCopy(act: () => void): void {
  const MUCH = 256
  let copies = 0
  Uint8Array.prototype.set = function (this: Uint8Array, ...args: Parameters<typeof set>) {
    if (args[0].length < MUCH || ++copies < 2) return set.apply(this, args)
    Uint8Array.prototype.set = set
    act()
    return set.apply(this, args)
  }
}
/** What an engine throws when the stack is full. Only this very one says that a call was cut off where the test wanted it. */
const FULL_STACK = new RangeError("Maximum call stack size exceeded.")
const breaksDown = (): never => {
  throw FULL_STACK
}
/** That copy throws, as it does when the stack is full. */
const cutCopy = (): void => atSecondCopy(breaksDown)
/** Whether `act` ended with that exception. */
function isThrown(act: () => void): boolean {
  try {
    act()
    return false
  } catch (error) {
    if (error !== FULL_STACK) throw error
    return true
  } finally {
    Uint8Array.prototype.set = set
  }
}
const countOf = (program: Program, byte: number): number =>
  program.bytes
    .subarray(BUFFER, BUFFER + LONG)
    .reduce((sum, one) => sum + (one === byte ? 1 : 0), 0)
/** Takes each signal that comes and runs `handler` for it. Tells how often it did. */
function handles(h: Hand, program: Program, handler: () => void): () => number {
  const { signals } = h.world
  const { slot } = h.task
  let handled = 0
  h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
  program.place.seat.dispatch = () => {
    const signal = signals.claimSignal(slot)
    if (signal !== Signal.INT) throw new Error(`the handler gets signal ${signal}`)
    const more = signals.claimSignal(slot)
    if (more !== 0) throw new Error(`signal ${more} still waits after that`)
    handled++
    handler()
    return 1
  }
  return () => handled
}
/** The end of the other thread came where the test wanted it. */
const isAlone = (f: Findings, { task: { slot }, world: { kernel } }: Hand): void =>
  f.equal("another thread is left", kernel.hasThreads(slot), false)
/** A process with two threads and the pipe 0 and 1. Answers the row of the other thread. */
function begin(h: Hand, program: Program): number {
  program.pipe()
  const other = thread(h, h.task, true)
  h.task.threaded = true
  return other
}
/** A regular file with `LONG` bytes, at its start. */
function fileOf(h: Hand, program: Program, byte: number): number {
  const fd = h.open("/open/a", { write: true })
  program.fill(byte)
  program.list([BUFFER, LONG])
  if (program.write(fd) !== 0 || program.moved !== LONG) throw new Error("the file is not written")
  program.seekTo(fd, 0)
  return fd
}
/**
 * Fills the pipe 1 but for `ROOM`, and begins a write of `LONG` bytes to it. When that waits, a signal comes. Everything is read only
 * when its handler runs, because a write that finds room again goes on before any handler.
 */
function interrupt(h: Hand, writer: Program, reader: Program, begins = (): void => {}): void {
  writer.list([BUFFER, PIPE_BYTES - ROOM])
  writer.write(1)
  writer.list([BUFFER, LONG])
  writer.onPark = () => void h.world.signals.kill(h.task.pid, Signal.INT)
  const { seat } = writer.place
  const { dispatch } = seat
  seat.dispatch = () => {
    seat.dispatch = dispatch
    reader.list([BUFFER, PIPE_BYTES])
    reader.read(0)
    return dispatch!()
  }
  begins()
  writer.write(1)
}
/** The handler of that signal jumps out of the write, which has moved `ROOM` bytes. */
function jumpOut(
  f: Findings,
  h: Hand,
  writer: Program,
  reader: Program,
  begins?: () => void,
): void {
  handles(h, writer, () => {
    throw JUMP
  })
  f.isTrue(
    "the handler jumped",
    isLeft(() => interrupt(h, writer, reader, begins)),
  )
  writer.place.seat.dispatch = undefined
  writer.onPark = () => {
    throw new Error("it waits")
  }
  f.equal("a file that the thread still keeps", kept(h), 0)
}
/** The thread `other` ends in the middle of the next long call. */
const endsSoon =
  ({ world: { kernel } }: Hand, other: number) =>
  (): void =>
    atSecondCopy(() => endProcess(kernel, other, THREAD_OVER))
/** The same write, whose process loses its other thread before it waits. The handler comes back, and the write says what it has moved. */
function waitsAlone(
  f: Findings,
  handlerOf: (h: Hand, writer: Program) => () => void,
): { h: Hand; reader: Program } {
  const h = new Hand(false)
  const [writer, reader] = [new Program(h), new Program(h)]
  const other = begin(h, writer)
  const handler = handlerOf(h, writer)
  const handled = handles(h, writer, () => {
    isAlone(f, h)
    handler()
  })
  reader.by = childOf(h, h.task, WORKER)
  interrupt(h, writer, reader, endsSoon(h, other))
  f.equal("how often the handler ran", handled(), 1)
  f.equal("what the write says", writer.moved, ROOM)
  f.equal("a file that the thread still keeps", kept(h), 0)
  f.isWhole(h)
  return { h, reader }
}
/** How many steps a read of an empty pipe makes until it sleeps, after one that a handler has left while it slept, or without that. */
function stepsUntilAsleep(f: Findings, isAfterLeft: boolean): number {
  const h = new Hand(false)
  const { kernel, at, tasks } = h.world
  let steps = 0
  h.with(newWorker(kernel.memory, at, WORKER, tasks, () => void steps++))
  const program = new Program(h)
  const { onPark } = program
  program.pipe()
  program.list([BUFFER, 5])
  handles(h, program, () => {
    throw JUMP
  })
  if (isAfterLeft) {
    program.onPark = () => void h.world.signals.kill(h.task.pid, Signal.INT)
    f.isTrue(
      "the handler jumped",
      isLeft(() => program.read(0)),
    )
  }
  program.onPark = onPark
  steps = 0
  f.equal("the read sleeps", program.read(0), undefined)
  f.isTrue("nobody counts the steps", steps > 0)
  f.isWhole(h)
  return steps
}
const startsProgram = (f: Findings, { task: { slot }, world }: Hand): void =>
  f.equal("the program is kept", keepProgram(world, slot), 0)
/** What a write of `LONG` new bytes to `fd` says, and how many of them come out of `from`. */
function writesOn(
  f: Findings,
  h: Hand,
  writer: Program,
  reader: Program,
  [from, fd]: readonly [number, number],
): void {
  writer.fill(THIRD)
  writer.list([BUFFER, LONG])
  f.equal("the next write", writer.write(fd), 0)
  f.equal("its count", writer.moved, LONG)
  const flags = h.world.by.setFlags(reader.by ?? h.task, from, FdFlag.NONBLOCK)
  f.equal("a read that never waits", flags, 0)
  reader.fill(0)
  reader.list([BUFFER, PIPE_BYTES])
  f.equal("bytes that came through the pipe", reader.read(from) === 0 ? reader.moved : 0, LONG)
  f.equal("those of the last write", countOf(reader, THIRD), LONG)
  f.equal("a file that the thread still keeps", kept(h), 0)
  f.isWhole(h)
}

/** Too long for one step of a truncate. */
const FAR_APART = "/open/far"
/** In which call a program breaks down, and how. */
interface Broken {
  /** The core that makes such a call. Each has its own way to be cut off in the middle. */
  readonly inRust: boolean
  /** What the thread keeps then, until the host ends it. */
  readonly keeps?: P
  readonly call: (h: Hand, program: Program) => void
  /** What the next program finds of it. */
  readonly after?: (f: Findings, h: Hand, next: Program) => void
}
function comparisonCalls(calls: WorkerCalls): CombinedCalls {
  if ("fast" in calls) return calls
  throw new Error("no calls in TypeScript in this Worker")
}
const BROKEN: Readonly<Record<string, Broken>> = {
  "a long read": {
    inRust: true,
    keeps: P.Uses,
    call: (_, program) => {
      cutCopy()
      program.read(0)
    },
  },
  "a long write": {
    inRust: true,
    keeps: P.Uses,
    call: (_, program) => {
      cutCopy()
      program.write(1)
    },
  },
  "a truncate of several steps": {
    inRust: true,
    keeps: P.Cuts,
    call: (h, program) => {
      const { core } = h.world.kernel
      if (!(core instanceof TimedCore)) throw new Error("no clock for the cut")
      makeFarApart(h, FAR_APART)
      core.afterFirstStep(breaksDown)
      program.truncate(FAR_APART, 0)
    },
    after: (f, h, next) => {
      f.isTrue("nothing was left to cut", h.world.root.look(FAR_APART).size > 0)
      f.equal("the next truncate", next.truncate(FAR_APART, 0), 0)
      f.equal("the size after it", h.world.root.look(FAR_APART).size, 0)
    },
  },
  "a call of TypeScript": {
    inRust: false,
    // A program's truncate never comes here, so it is called itself. The file is cut and closed again when it breaks down.
    call: ({ world }, { by }) => {
      const files = comparisonFiles(world.files)
      const { waited } = files
      files.waited = (...asked) => {
        files.waited = waited
        const errno = waited.apply(files, asked)
        return errno === 0 ? breaksDown() : errno
      }
      truncatePath(comparisonCalls(world.calls), by!, AT_CWD, "/open/b", 0)
    },
  },
}
/** The host ends these threads of a process that broke down. */
function bury(f: Findings, h: Hand, ...threads: readonly number[]): void {
  const { kernel } = h.world
  abandonCall(h.world)
  f.equal("the lock", kernel.mutex.holder, 0)
  for (const slot of threads.slice(1)) endProcess(kernel, slot, THREAD_OVER)
  endProcess(kernel, threads[0]!, 0)
  f.isWhole(h)
}
/** A process with two threads breaks down in `call`. The host ends it, and another one of this Worker makes its calls. */
function breakDown(f: Findings, { call, keeps, after }: Broken): void {
  const h = new Hand(false)
  const { kernel } = h.world
  const [doomed, next] = [new Program(h), new Program(h)]
  next.pipe()
  const file = fileOf(h, next, OWN)
  const victim = childOf(h, h.task, WORKER)
  const other = thread(h, victim, true)
  victim.threaded = true
  doomed.by = victim
  doomed.list([BUFFER, FILLED])
  f.equal("the pipe is filled", doomed.write(1), 0)
  doomed.list([BUFFER, LONG])
  f.isTrue(
    "it broke down",
    isThrown(() => call(h, doomed)),
  )
  if (keeps !== undefined)
    f.isTrue("the call has not kept its file", kernel.proc(victim.slot, keeps) !== 0)
  bury(f, h, victim.slot, other)
  if (keeps !== undefined) f.equal("what the call still keeps", kernel.proc(victim.slot, keeps), 0)
  next.fill(0)
  next.list([BUFFER, LONG])
  f.equal("a read of the file", next.read(file), 0)
  f.equal("its count", next.moved, LONG)
  f.equal("bytes of the file", countOf(next, OWN), LONG)
  after?.(f, h, next)
  next.list([BUFFER, PIPE_BYTES])
  f.equal("a read of all that is in the pipe", next.read(0), 0)
  f.isTrue(`${next.moved} bytes are left in the pipe`, next.moved! >= FILLED - LONG)
  writesOn(f, h, next, next, [0, 1])
}

const brokenIn = (call: string): string => `${call} broke down, and another program follows`

/** Calls that change the files. Each is cut off before every one of its steps. */
const CUT: Readonly<Record<string, (h: Hand) => number>> = {
  "makes a directory": ({ task, world: { by } }) => by.mkdir(task, AT_CWD, "/open/more", 0o755),
  "removes a file": ({ task, world: { by } }) => by.unlink(task, AT_CWD, "/open/b"),
  "moves a directory": ({ task, world: { by } }) =>
    by.rename(task, AT_CWD, "/open/d", AT_CWD, "/home/u/d"),
}
const cutOff = (name: string): string =>
  `a call that ${name} is cut off, and somebody has typed Ctrl-C meanwhile`
/** Each of them has more steps than this. */
const FEWEST_STEPS = 40
const LEADER = 2
const CTRL_C = 3
/**
 * A process with a file, and with the terminal of its session. Its first thread has ended and its other one hasn't begun, so a signal
 * ends it at once. Answers the terminal.
 */
function leaderOf(h: Hand): number {
  const { by, kernel } = h.world
  h.as(LEADER).open("/etc/passwd")
  const { slot } = h.task
  by.expectSessionLeader(h.task)
  const terminal = makeTerminal(kernel)
  const fd = openSide(kernel, slot, terminal)
  const isOpen = fd >= 0 && kernel.proc(slot, P.Terminal) === terminal + 1
  if (!isOpen) throw new Error(`the session has no terminal: ${fd}`)
  thread(h, h.task, false)
  endProcess(kernel, slot, THREAD_OVER)
  return terminal
}
/** Whether the call had the lock at that step, or `undefined` when it is over before that. */
function cutWhileTyping(f: Findings, call: (h: Hand) => number, step: number): boolean | undefined {
  const h = new Hand(false)
  const { at, kernel, tasks } = h.world
  const terminal = leaderOf(h)
  let left = Infinity
  const doomed = newWorker(kernel.memory, at, WORKER, tasks, () => {
    if (left-- === 0) breaksDown()
  })
  const other = newWorker(kernel.memory, at, OTHER, tasks)
  // It plays the page, which leaves a note when somebody else has the lock.
  other.kernel.mutex.mayPark = false
  const runs = (): boolean => other.kernel.proc(tasks[LEADER]!.slot, P.State) === ProcState.Running
  h.with(doomed).as(0)
  left = step
  let answer: number | undefined
  const isCut = isThrown(() => void (answer = call(h)))
  left = Infinity
  if (!isCut) {
    f.equal("the whole call", answer, 0)
    return undefined
  }
  const isHeld = h.world.lockHolder !== 0
  f.isTrue(`step ${step}: the other process has ended too early`, runs())
  f.equal("keys", pageSide(other.kernel).type(terminal, Uint8Array.of(CTRL_C)), 1)
  f.equal(`step ${step}: whether the signal waits for the lock`, runs(), isHeld)
  abandonCall(doomed)
  f.isTrue(`step ${step}: the signal has not ended the other process`, !runs())
  h.with(other)
  f.isWhole(h)
  f.equal("another Worker's change", other.by.mkdir(h.task, AT_CWD, "/open/another", 0o755), 0)
  f.isWhole(h)
  return isHeld
}
function cutAtEachStep(f: Findings, call: (h: Hand) => number): void {
  let [step, held] = [0, 0]
  while (f.wrong.length === 0) {
    const isHeld = cutWhileTyping(f, call, step)
    if (isHeld === undefined) break
    if (isHeld) held++
    step++
  }
  if (f.wrong.length > 0) return
  f.isTrue(`it is over after ${step} steps`, step > FEWEST_STEPS)
  f.isTrue("it never had the lock when it was cut off", held > 0)
}

const UNSHOWN =
  "a print is cut off with its clean-up, and after the next call the page sees all that was printed"
/** Another size than the terminal has. */
const [ROWS, COLUMNS] = [25, 80]
/**
 * What the page sees after a print whose stack is full from that step on, and what it still finds once somebody has looked after the
 * terminal. Undefined when the print is over before that step.
 */
function printCutOff(f: Findings, step: number): readonly [seen: string, late: string] | undefined {
  const h = new Hand(false)
  const { at, kernel, tasks } = h.world
  const terminal = makeTerminal(kernel)
  const fd = openSide(kernel, h.task.slot, terminal, false)
  let left = Infinity
  const doomed = newWorker(kernel.memory, at, WORKER, tasks, () => {
    if (left-- <= 0) breaksDown()
  })
  const page = pageSide(newWorker(kernel.memory, at, OTHER, tasks).kernel)
  const look = (): string => {
    const into = new Uint8Array(LITTLE)
    return new TextDecoder().decode(into.subarray(0, page.look(terminal, into)))
  }
  const program = new Program(h.with(doomed))
  program.fill(OWN)
  program.list([BUFFER, 5])
  left = step
  isThrown(() => program.write(fd))
  const isOver = left >= 0
  if (!isOver) isThrown(() => abandonCall(doomed))
  left = Infinity
  doomed.kernel.awaitLock()
  f.equal(`step ${step}: the lock`, kernel.mutex.holder, 0)
  const seen = look()
  page.askSize(terminal, ROWS, COLUMNS)
  return isOver ? undefined : [seen, look()]
}

/** Its call keeps the file when it begins, and has no other thread any more when it waits. */
const ALONE = "the other thread ends in the middle of a long write"
const LEFT_WAIT = "a read was left while it slept, and the next one sleeps as soon as it has looked"
const SEND = "a send of a long datagram broke down, and another program sends one"
const LAST_USE = "a long read broke down after another thread had closed its file, which is deleted"

const THIRD_WORKER = OTHER + 1
const GONE_WITH_LOCK =
  "a Worker has found a broken name, and is gone with the lock before it can say so"
/** What the Worker that has found a broken name does next, which gives the lock back and ends with an error. */
const NEXT: Readonly<Record<string, (kernel: Scheduler) => void>> = {
  "it cleans up": ({ core }) => core!.abandon(),
  "its clean-up was cut off too, so the next call does that": (kernel) => kernel.awaitLock(),
}
const foundThen = (next: string): string => `a Worker has found a broken name, and ${next}`

/** Breaks the row of a name, and has the program find it. Everything stays as the trap has left it. Answers the row. */
function findBroken(h: Hand, name: string): number {
  const { at, kernel, store: w } = h.world
  const rows = new FileRows({ memory: kernel.memory, at, w })
  const directory = w[rows.entryIn(ROOT_INO, "open") + D.CHILD]!
  const entry = rows.entryIn(directory, name)
  w[entry + D.CHILD] = 0
  const program = new Program(h)
  try {
    program.rename(AT_CWD, `/open/${name}`, AT_CWD, "/open/new")
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error
    return (entry - at.dentry) / D.WORDS
  }
  throw new Error("rename returned to the program")
}

/** What a Worker has noted about the first row that it found broken. */
const placeIn = (words: Int32Array): string => {
  const reason = words[G.Broken]!
  return brokenTable(reason & BrokenWord.PLACE_MASK, reason >>> BrokenWord.PLACE_BITS).message
}
const childless = (row: number): string => `Broken kernel table: entry without child at row ${row}`

/** What it throws. */
function messageOf(act: () => unknown): string {
  try {
    return `nothing, and answers ${act()}`
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
function isToldToLeave(act: () => void): boolean {
  try {
    act()
    return false
  } catch (error) {
    if (!(error instanceof Condemned)) throw error
    return true
  }
}

/** Another process opens `/open/b` to write until it has this row of the open files. */
function takesRow({ by, kernel }: World, victim: Task, row: number): boolean {
  const MOST = 60
  for (let tries = 0; tries < MOST; tries++) {
    const fd = by.open(victim, AT_CWD, "/open/b", true, 0, Access.Write, 0, 0)
    if (fd < 0) throw new Error(`it can't open the file: ${fd}`)
    if (kernel.file(victim.slot, fd) === row) return true
  }
  return false
}

const cases: Readonly<Record<string, Case>> = {
  [GONE_WITH_LOCK](f) {
    const h = new Hand(false)
    const { kernel, words } = h.world
    // It plays the page.
    const { broken } = h.other.kernel
    const heard: string[] = []
    broken.errorOf = brokenTable
    broken.onFound = (error) => heard.push(error.message)
    f.equal("before that", broken.found(), undefined)
    const row = findBroken(h, "a")
    const { holder } = kernel.mutex
    f.isTrue("the lock is held", kernel.mutex.held())
    f.equal("what the page finds", broken.found(), broken.error)
    f.equal("who has the lock then", kernel.mutex.holder, holder)
    f.equal("why the system is over", words[G.Over], Over.STOPPED)
    const place = childless(row)
    f.equal("what it heard", heard.join(), place)
    // The lock never comes back, so a call that asked for it would wait for good.
    const page = coreOf(h.other)
    const made: string[] = []
    const calls: Readonly<Record<string, () => unknown>> = {
      "a program's call for the page": () => page.make(PAGE_ITSELF, () => made.push("the first")),
      "a call of its own": () => page.ask(() => made.push("the second")),
    }
    for (const [what, call] of Object.entries(calls)) f.equal(what, messageOf(call), place)
    f.equal("the calls that were made", made.join(), "")
  },
  ...Object.fromEntries(
    Object.entries(NEXT).map(([next, act]): [string, Case] => [
      foundThen(next),
      (f) => {
        const h = new Hand(false)
        const { at, kernel, store, tasks, words } = h.world
        const row = findBroken(h, "a")
        const first = words[G.Broken]
        f.equal("what is noted", placeIn(words), childless(row))
        f.isTrue("the lock is held", kernel.mutex.held())
        f.isTrue(
          "it leaves",
          isToldToLeave(() => act(kernel)),
        )
        f.equal("the lock", kernel.mutex.holder, 0)
        f.equal("words of the change that are left", store[Head.UNDO], 0)
        // The next Worker would wait for a lock that never comes back.
        if (f.wrong.length > 0) return
        // The page hasn't ended this Worker yet.
        findBroken(h.with(newWorker(kernel.memory, at, THIRD_WORKER, tasks)), "b")
        f.equal("the place after somebody else has found another one", words[G.Broken], first)
        f.equal("why the system is over", words[G.Over], Over.STOPPED)
      },
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(BROKEN).map(([name, broken]): [string, Case] => [
      brokenIn(name),
      (f) => breakDown(f, broken),
    ]),
  ),
  [SEND](f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const HERE = inet(5000)
    const to = talker.socket(Domain.INET4, SocketType.DGRAM)
    const from = talker.socket(Domain.INET4, SocketType.DGRAM)
    talker.bind(to, HERE)
    const victim = childOf(h, h.task, WORKER)
    const doomed = new Talker(f, h, victim)
    cutCopy()
    f.isTrue(
      "it broke down",
      isThrown(() => void doomed.sendTo(from, HERE, OWN, LONG)),
    )
    bury(f, h, victim.slot)
    f.equal("the next send", talker.sendTo(from, HERE, THIRD, LONG), 0)
    f.equal("how much of it went", talker.told, LONG)
    talker.receives(to, THIRD, LONG)
    f.equal("a second one", talker.receive(to, LONG, Message.DONTWAIT), Errno.AGAIN)
    f.equal("files that the thread still keeps", kept(h) + keptToo(h), 0)
    f.isWhole(h)
  },
  // Only the call has the file then. Nobody else lets go of it, so the end of its thread has to.
  [LAST_USE](f) {
    const h = new Hand(false)
    const { files, kernel } = h.world
    const doomed = new Program(h)
    const before = handlesOf(files).length
    const fd = fileOf(h, doomed, OWN)
    h.unlink("/open/a")
    const victim = childOf(h, h.task, WORKER)
    f.equal("the close of the first process", h.world.five.close(fd), 0)
    const other = secondThread(h, victim)
    doomed.by = victim
    f.isTrue(
      "it broke down",
      isThrown(() => {
        atSecondCopy(() => {
          f.equal("the close of the other thread", kernel.core?.close(other.slot, fd), 0)
          f.isTrue("the file is still in the table", kernel.file(victim.slot, fd) < 0)
          breaksDown()
        })
        doomed.read(fd)
      }),
    )
    f.isTrue("the call has kept its file", kernel.proc(victim.slot, P.Uses) !== 0)
    f.equal("open files before the end", handlesOf(files).length, before + 1)
    bury(f, h, victim.slot, other.slot)
    f.equal("open files after it", handlesOf(files).length, before)
    f.equal("files that wait to be freed", files.w[Head.DYING]!, 0)
  },
  ...Object.fromEntries(
    Object.entries(CUT).map(([name, call]): [string, Case] => [
      cutOff(name),
      (f) => cutAtEachStep(f, call),
    ]),
  ),
  [UNSHOWN](f) {
    const seen = new Set<string>()
    for (let step = 0; f.wrong.length === 0; step++) {
      const printed = printCutOff(f, step)
      if (!printed) break
      seen.add(printed[0])
      f.equal(`step ${step}: what the page finds only later`, printed[1], "")
    }
    if (f.wrong.length === 0) f.equal("what it saw", Array.from(seen).join(), ",AAAAA")
  },
  [`${ALONE}: it is left, and a reader hears of the end of its pipe`](f) {
    const h = new Hand(false)
    const [writer, reader] = [new Program(h), new Program(h)]
    const other = begin(h, writer)
    reader.by = childOf(h, h.task, WORKER)
    jumpOut(f, h, writer, reader, endsSoon(h, other))
    isAlone(f, h)
    h.world.processes.end(reader.by.slot, 0)
    reader.by = undefined
    h.world.five.close(1)
    reader.list([BUFFER, LONG])
    f.equal("the read", reader.read(0), 0)
    f.equal("its count", reader.moved, 0)
    f.isWhole(h)
  },
  [`${ALONE}: its handler makes a long write of its own`](f) {
    const { h, reader } = waitsAlone(f, (_, writer) => {
      writer.pipe()
      return () => {
        writer.list([BUFFER, LONG])
        f.equal("the write of the handler", writer.write(3), 0)
        f.equal("its count", writer.moved, LONG)
      }
    })
    reader.list([BUFFER, PIPE_BYTES])
    f.equal("bytes in the other pipe", reader.read(2) === 0 ? reader.moved : 0, LONG)
    f.isWhole(h)
  },
  [`${ALONE}: its handler starts a program from a file`](f) {
    waitsAlone(f, (h) => () => startsProgram(f, h))
  },
  [`${ALONE}: its handler begins a thread and makes a call with two open directories`](f) {
    const { h } = waitsAlone(f, (h, writer) => {
      const [from, to] = [h.open("/open"), h.open("/open/d")]
      return () => {
        thread(h, h.task, true)
        f.equal("the rename", writer.rename(from, "a", to, "moved"), 0)
      }
    })
    f.equal("the file in its new place", h.stat("/open/d/moved"), 0)
  },
  "a write was left, the other thread ended, and a read of a file follows"(f) {
    const h = new Hand(false)
    const [program, reader] = [new Program(h), new Program(h)]
    const other = begin(h, program)
    const fd = fileOf(h, program, OWN)
    jumpOut(f, h, program, reader)
    h.world.processes.end(other, THREAD_OVER)
    f.equal("threads are left", h.world.kernel.hasThreads(h.task.slot), false)
    program.fill(0)
    f.equal("the read of the file", program.read(fd), 0)
    f.equal("its count", program.moved, LONG)
    f.equal("bytes of the file", countOf(program, OWN), LONG)
    f.isWhole(h)
  },
  "a write was left, and one that goes out in parts to another pipe follows"(f) {
    const h = new Hand(false)
    const [writer, reader] = [new Program(h), new Program(h)]
    begin(h, writer)
    writer.pipe()
    jumpOut(f, h, writer, reader)
    const drain = (fd: number): number => {
      h.world.by.setFlags(h.task, fd, FdFlag.NONBLOCK)
      reader.list([BUFFER, PIPE_BYTES])
      return reader.read(fd) === 0 ? reader.moved! : 0
    }
    writer.list([BUFFER, PIPE_BYTES - LITTLE])
    f.equal("the other pipe is filled", writer.write(3), 0)
    let came = 0
    writer.onPark = () => void (came += drain(2))
    writer.list([BUFFER, PARTED])
    f.equal("the next write", writer.write(3), 0)
    f.equal("its count", writer.moved, PARTED)
    f.equal("what came later into the first pipe", drain(0), 0)
    f.equal("what the other pipe got", came + drain(2), PIPE_BYTES - LITTLE + PARTED)
    f.isWhole(h)
  },
  "a write was left, and the thread starts a program from a file"(f) {
    const h = new Hand(false)
    const [program, reader] = [new Program(h), new Program(h)]
    begin(h, program)
    jumpOut(f, h, program, reader)
    startsProgram(f, h)
    f.isWhole(h)
  },
  "a write was left, and a call with two open directories follows"(f) {
    const h = new Hand(false)
    const [program, reader] = [new Program(h), new Program(h)]
    begin(h, program)
    const [from, to] = [h.open("/open"), h.open("/open/d")]
    jumpOut(f, h, program, reader)
    f.equal("the rename", program.rename(from, "a", to, "moved"), 0)
    f.equal("the file in its new place", h.stat("/open/d/moved"), 0)
    // The rename has the lock from its look at the directories to its end, so it keeps nothing and lets go of nothing.
    program.list([BUFFER, 5])
    f.equal("the short write", program.write(1), 0)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
  },
  "a write was left, and one to another pipe follows"(f) {
    const h = new Hand(false)
    const [writer, reader] = [new Program(h), new Program(h)]
    begin(h, writer)
    writer.pipe()
    reader.by = childOf(h, h.task, WORKER)
    jumpOut(f, h, writer, reader)
    writesOn(f, h, writer, reader, [2, 3])
  },
  "a write was left, and one to a new pipe with the same number follows"(f) {
    const h = new Hand(false)
    const [writer, reader] = [new Program(h), new Program(h)]
    begin(h, writer)
    reader.by = childOf(h, h.task, WORKER)
    jumpOut(f, h, writer, reader)
    for (const end of [0, 1]) h.world.five.close(end)
    writer.pipe()
    reader.by = childOf(h, h.task, WORKER)
    writesOn(f, h, writer, reader, [0, 1])
  },
  "a write was left, and another process gets the row of its open file"(f) {
    const h = new Hand(false)
    const { five, kernel, root, tasks } = h.world
    const [writer, reader] = [new Program(h), new Program(h)]
    begin(h, writer)
    reader.by = childOf(h, h.task, WORKER)
    jumpOut(f, h, writer, reader)
    endProcess(kernel, reader.by.slot, 0)
    const stale = kernel.file(h.task.slot, 1)
    for (const end of [0, 1]) five.close(end)
    const victim = tasks[1]!
    const before = root.read("/open/b").join()
    f.equal("the row was taken", takesRow(h.other, victim, stale), true)
    writer.pipe()
    f.isTrue("the new pipe has that row", kernel.file(h.task.slot, 1) !== stale)
    reader.by = childOf(h, h.task, WORKER)
    writesOn(f, h, writer, reader, [0, 1])
    f.equal("the file of the other process", root.read("/open/b").join(), before)
  },
  // With what the one before has noted it would not sleep the first time, but look once more.
  [LEFT_WAIT](f) {
    f.equal("steps before it sleeps", stepsUntilAsleep(f, true), stepsUntilAsleep(f, false))
  },
  "a write was left, and a short one to a file follows"(f) {
    const h = new Hand(false)
    const [writer, reader] = [new Program(h), new Program(h)]
    begin(h, writer)
    const fd = h.open("/open/a", { write: true })
    reader.by = childOf(h, h.task, WORKER)
    jumpOut(f, h, writer, reader)
    writer.list([BUFFER, 5])
    f.equal("the write of 5 bytes", `${writer.write(fd)}, ${writer.moved} bytes`, "0, 5 bytes")
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
  },
}

const NEEDS_RUST: ReadonlySet<string> = new Set(
  Object.keys(cases).filter(
    (name) =>
      name === GONE_WITH_LOCK ||
      name === SEND ||
      name === LAST_USE ||
      name.startsWith(ALONE) ||
      Object.keys(NEXT).some((next) => name === foundThen(next)) ||
      Object.entries(BROKEN).some(([call, { inRust }]) => inRust && name === brokenIn(call)),
  ),
)
/** They go with that core. */
const NEEDS_TYPESCRIPT: ReadonlySet<string> = new Set(
  Object.entries(BROKEN).flatMap(([call, { inRust }]) => (inRust ? [] : [brokenIn(call)])),
)
/** Only the build for tests can be cut off at any step. */
const NEEDS_STEPS: ReadonlySet<string> = new Set(
  [LEFT_WAIT, UNSHOWN].concat(Object.keys(CUT).map(cutOff)),
)
stopClock()
await chooseCore(chosen, coreFile)
const isRust = chosen === Core.RUST || chosen === Core.CHECKED
await runCases(
  cases,
  (name) =>
    (isRust ? NEEDS_TYPESCRIPT : NEEDS_RUST).has(name) ||
    (!answering.isStepped && NEEDS_STEPS.has(name)),
)
