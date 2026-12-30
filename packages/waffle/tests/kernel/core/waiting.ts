/**
 * How a call waits: what ends its wait, what becomes of its open file, and the signal handlers that are due when it is over.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/waiting.ts [CASE...]`.
 */
import { HostSignals } from "../host-signals.ts"
import { act as applyAction, LibcOpen } from "../../../kernel/worker/task/spawn.ts"
import { setProcessWord, endProcess, forkChild } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { BLOCK, FileActionKind } from "../../../kernel/abi/calls.ts"
import { newBroken } from "../../../kernel/abi/gate.ts"
import { causeOf, NO_RESTART } from "../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import {
  Access,
  ChildCode,
  Clock,
  EFAULT,
  ENXIO,
  EPIPE,
  FdFlag,
  Open,
  Signal,
  SignalMode,
  Whence,
  TIMER_ABSTIME,
} from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { LONG_TIME, TIME_UNITS } from "../../../kernel/core/long-times.ts"
import type { Waits } from "../../../kernel/core/waits.ts"
import { MAX_FIFOS, MAX_LOCKS } from "../../../kernel/tables/rows.ts"
import { FROM_THREAD, LIBC_CANCEL } from "../../../kernel/abi/process.ts"
import { DupFlag, NO_DISPATCH } from "../../../kernel/abi/file-calls.ts"
import { MaskChange, Ready, WaitResult } from "../../../kernel/tables/process.ts"
import {
  FD_CLOEXEC,
  FD_FILE,
  PROC_BASE,
  Errno,
  F,
  Futex,
  G,
  Job,
  NONE,
  P,
  signaled,
  THREAD_OVER,
  W,
  WORKER_BASE,
} from "../../../kernel/tables/layout.ts"
import { LoadState, Head } from "../../../kernel/tables/store.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { Ctl } from "../../../kernel/tables/events.ts"
import { LockErrno, LockMode, NO_END } from "../../../kernel/tables/file-locks.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { setShared, sharedNow, wallNow } from "../../../store/clock.ts"
import { AT_CWD, OTHER, stopClock, WORKER, type World } from "../world.ts"
import { allSaved } from "../compare/case.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { bridgesAlone, coreFile } from "./files.ts"
import { ColdFile } from "./cold-file.ts"
import { type Case, type Findings, onWaits, runCases } from "./findings.ts"
import { kill, Rights, setpgid, signal, threadKill } from "./programs.ts"
import { childOf, NEXT, secondThread, START, thread } from "./relatives.ts"
import { Command, FIFO, Flock, makeFifo } from "./added.ts"
import { Asleep, BUFFER, isLeft, JUMP, OUT, Program, threadsMemory } from "./program.ts"
import { chooseCore, watch } from "./version.ts"
import { Talker } from "./talker.ts"
import { inet } from "./socket-steps.ts"
import { Timing } from "./timers.ts"
import { type Told, Watching } from "./watching.ts"

const PIPE_BYTES = 65536
const WASM_PAGE = 65536
const LITTLE = 100
const LONG_SLEEP_MS = 100_000
const AN_HOUR_MS = 3_600_000
const SHORT_SLEEP_MS = 20
const TIMER_BYTES = 8
const NS_PER_SECOND = 1_000_000_000
/** What a program's dispatcher answers after a handler, and after one with `SA_RESTART`. */
const RAN = 1
const RAN_AND_RESTARTS = 1 | 2
const [OLD, NEW, WRITTEN] = [0x4f, 0x4e, 0x57]
const chosen = coreNamed(process.env.LAB_CORE)
/** From this time on the byte beside it says something else, after about 9 hours. */
const LONG_RUN = LONG_TIME.STEP + LONG_TIME.MARGIN
/** What `P.LongTimes` says of the three times that others change. */
const OTHER_TIMES = 0x03_02_01_00
/** A world in which a test can do something before every store and every atomic access of the core that is built for that. */
function watched(): { readonly h: Hand; readonly steps: { before: () => void } } {
  const steps = { before: (): void => {} }
  const { stores } = watch
  watch.stores = (...given) => {
    const next = stores?.(...given)
    return (site, address) => {
      steps.before()
      next?.(site, address)
    }
  }
  const h = new Hand(false)
  watch.stores = stores
  return { h, steps }
}
/**
 * In TypeScript a call that never waits comes back first, and the handler runs at the end of the next one that can. A handler
 * ends a call that waits for the disk. It takes any time for a sleep, and saves a file for `O_SYNC` that is only in memory. That
 * core is a copy that goes when the last call is in Rust, so it stays as it is.
 */
const ONLY_IN_RUST: ReadonlySet<string> = new Set([
  "programs that read one pipe are woken in turns, so that each gets something",
  "a handler without SA_RESTART runs while a call waits for the disk, and the call goes on",
  "a handler is due, and runs before a call comes back",
  "every call that Rust has asks for handlers when it is over",
  "a call that waits for a lock puts that aside for a handler",
  // What Linux does, and the TypeScript core never did.
  "a read that is stopped while it waits ends for a handler, and leaves what came meanwhile",
  "a write with O_SYNC to a file in memory does not wait",
  "a FIFO that a handler finds isn't open",
  // TypeScript takes the marks of all of them away before it wakes the first.
  "a full stack that cuts short what one woken program does leaves the others",
  "other threads don't see a FIFO that is being opened",
  "a child of posix_spawn gets its end of a FIFO when somebody opens the other, and its parent waits",
  "another thread takes the last descriptor while an open of a FIFO waits",
  "another thread starts a program while an open of a FIFO waits",
  "a range counted from the position or the end stays while its lock waits",
  "pipes, FIFOs and whatever else is open can be locked",
  "a descriptor that is only a name can't be locked",
  "another thread closes the descriptor while a lock on bytes waits",
  "a circle of processes in which a second thread waits",
  "a circle with the lock of an open file in it",
  "flock looks at the operation before the descriptor",
  "every call looks at the clock when its turn is over, and goes on",
  "a program that calls for more than one turn stays in Rust",
  "a program that was told to end doesn't hear that it can't start a thread",
  "a stop that comes between two calls holds before the next one comes back",
  "a write with O_SYNC of nothing, or to a file in memory, does not wait",
  // As `docs/host-abi.md` says. The TypeScript core takes 8 bytes for the mask whatever the length is, unless that is 0.
  "a wait whose mask has another length is refused",
])
/** With calls left before the next look at the clock, and with none. */
const BUDGETS = [1000, 0] as const

const WAIT = "__waffle_wait32"
const TAKE = "sigtimedwait"
const CLAIM = "claim_signal"
/** As the tables have the status of a program that has ended by itself. */
const EXITED_WITH_3 = 3 << 8

const kept = ({ task, world }: Hand): number => world.kernel.proc(task.slot, P.Uses)
/** A program that takes the place of the one that runs. */
const NEXT_PROGRAM = {
  kind: Job.Exec,
  module: 0,
  block: 0,
  value: 0,
  bytes: 0,
  arena: 0,
  from: NONE,
} as const
const NEXT_RUNS = { path: "/bin/next", args: new Uint8Array(0), name: "next" }
/** The handler of `SIGINT` runs `act`. Answers how often it ran. */
function handles(h: Hand, program: Program, answer: number, act = (): void => {}): () => number {
  h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
  let handled = 0
  program.place.seat.dispatch = () => {
    if (h.world.signals.claimSignal(h.task.slot) !== Signal.INT) return 0
    handled++
    act()
    return answer
  }
  return () => handled
}
/** Another thread takes the signal before the handler of this one runs. Tells how often this one looked for its handler. */
function losesSignal(f: Findings, h: Hand, program: Program): () => number {
  handles(h, program, RAN)
  let looks = 0
  program.place.seat.dispatch = () => {
    looks++
    f.equal("the signal", h.world.signals.claimSignal(h.task.slot), Signal.INT)
    return 0
  }
  return () => looks
}
/** The first wait runs `act`, which has to end it, and the program is not there to wait for more. */
const onFirstWait = (program: Program, act: () => void): (() => number) => onWaits(program, act)
/** A signal in a mask of the program. */
const bitOf = (signal: number): bigint => 1n << BigInt(signal - 1)
/** The program's mask, as `sigprocmask` has it. */
const maskOf = ({ task, world: { kernel } }: Hand): bigint =>
  BigInt(kernel.proc(task.slot, P.Blocked) >>> 1)
const send = ({ task, world: { kernel } }: Hand): void =>
  void new HostSignals(kernel).kill(task.pid, Signal.INT)
/** A signal comes while `call` waits, and its handler jumps out of the call. No other one runs after that. */
function jumpsOut(f: Findings, h: Hand, program: Program, call: () => void): void {
  handles(h, program, RAN, () => {
    throw JUMP
  })
  onFirstWait(program, () => send(h))
  f.isTrue("it jumps", isLeft(call))
  program.place.seat.dispatch = undefined
}
/**
 * A signal is due when the next call begins to wait, so its handler runs before that call sleeps. It may nap itself, and then does
 * `act`. Any other sleep throws.
 */
function handlesEarly(
  h: Hand,
  program: Program,
  naps: boolean,
  act: () => void,
  answer = RAN_AND_RESTARTS,
): () => number {
  let isNapping = false
  const handled = handles(h, program, answer, () => {
    isNapping = naps
    if (naps) program.sleep(Clock.MONOTONIC, SHORT_SLEEP_MS, true)
    isNapping = false
    act()
  })
  program.onPark = () => {
    if (!isNapping) throw new Asleep("the call sleeps")
  }
  send(h)
  return handled
}
/** Such a handler puts a pipe with bytes in the place of the one that a read has just found empty. */
function replacesEarly(f: Findings, naps: boolean, isThreaded: boolean): void {
  const h = new Hand(false)
  const [reader, writer] = [new Program(h), new Program(h)]
  reader.pipe()
  reader.pipe()
  if (isThreaded) secondThread(h)
  const handled = handlesEarly(h, reader, naps, () => {
    f.equal("a file that the thread keeps in the handler", kept(h), 0)
    f.equal("the other pipe for the descriptor", h.world.by.dup(h.task, 2, 0, true, false), 0)
    writes(f, writer, 3, NEW)
  })
  reads(f, reader, 0, NEW)
  f.equal("handlers that ran", handled(), 1)
  f.equal("a file that the thread still keeps", kept(h), 0)
  f.isWhole(h)
}
function writes(f: Findings, program: Program, fd: number, byte: number): void {
  program.fill(byte)
  program.list([BUFFER, LITTLE])
  f.equal(`write to ${fd}`, program.write(fd), 0)
}
/** A read of more than a step has keeps its file from the beginning, and any other one only while it waits. */
function reads(f: Findings, program: Program, fd: number, byte: number, most = PIPE_BYTES): void {
  program.list([BUFFER, most])
  f.equal(`read of ${fd}`, program.read(fd), 0)
  f.equal(`read of ${fd}, its count`, program.moved, LITTLE)
  f.equal(`read of ${fd}, the pipe`, program.bytes[BUFFER], byte)
}
/** In TypeScript the number is in the program's memory from the beginning, and only the result comes later. */
function isUntold(f: Findings, what: string, program: Program): void {
  if (chosen !== Core.TYPESCRIPT) f.equal(what, program.opened, undefined)
}
/** That the program's last call needed nothing of the TypeScript core. */
function isInRust(f: Findings, { world: { kernel } }: Hand, name: string): void {
  if (!(kernel.core instanceof CheckedCore)) return
  const { taken, missed } = kernel.core.tally.calls[name]!
  f.equal(`${name}, calls in TypeScript`, missed, 0)
  f.isTrue(`${name} was never made`, taken > 0)
}
const SAVED = "/open/saved"
const SAVES: Readonly<Record<string, (program: Program, fd: number) => number | undefined>> = {
  fd_sync: (program, fd) => program.sync(fd),
  fd_datasync: (program, fd) => program.datasync(fd),
  sync: (program) => program.syncAll(),
}
/** Opens a new file. A write to it is over when the disk has the bytes. */
function opensSaving({ task, world: { by } }: Hand, flag: number, path = SAVED): number {
  return by.open(task, AT_CWD, path, true, Open.CREAT, Access.WRITE, flag, 0o644)
}
/** What the disk Worker says to all who have asked so far, and wakes. */
function answersSaves(f: Findings, { world: { files, wakes } }: Hand, errno = 0): void {
  const wanted = Atomics.load(files.w, Head.SYNC_WANT)
  f.isTrue("nobody asked the disk", wanted !== Atomics.load(files.w, Head.SYNC_DONE))
  Atomics.store(files.w, Head.SYNC_ERRNO, errno)
  Atomics.store(files.w, Head.SYNC_DONE, wanted)
  wakes.diskAnswered()
}
/** Where threads wait for each other. */
const [OUTER, INNER] = [64, 128] as const
const ALL = 0xffff
/** A program with two threads. The first one waits, and the second one does everything else. */
function twoThreads(h: Hand): { first: Program; second: Program } {
  const memory = threadsMemory()
  const [first, second] = [new Program(h, 1, memory), new Program(h, 1, memory)]
  second.by = secondThread(h)
  return { first, second }
}
const waitersOf = ({ task, world: { kernel } }: Hand): number => kernel.proc(task.slot, P.Waiters)
/** Nobody waits for a word any more, and the wait that ended has used up its wake. */
function nobodyWaits(f: Findings, h: Hand): void {
  f.equal("threads that wait", waitersOf(h), 0)
  f.equal("what is left of the wait", h.world.kernel.proc(h.task.slot, P.Futex), Futex.None)
}
const setWord = ({ view }: Program, address: number, value: number): void =>
  view.setInt32(address, value, true)
/**
 * The first thread waits, and a signal comes, perhaps after its wake. The handler waits for another word, and only a wake there
 * lets it go on.
 */
function waitsInHandler(f: Findings, isWokenBefore: boolean): void {
  const h = new Hand(false)
  const { first, second } = twoThreads(h)
  let inner: number | undefined
  const handled = handles(h, first, RAN, () => void (inner = first.waitAt(INNER)))
  const sleeps = onWaits(
    first,
    () => {
      if (isWokenBefore) f.equal("threads woken before the signal", second.wakeAt(OUTER, ALL), 1)
      send(h)
    },
    () => {
      f.equal("threads that still wait outside", second.wakeAt(OUTER, ALL), 0)
      f.equal("threads that wait in the handler", second.wakeAt(INNER, ALL), 1)
    },
  )
  f.equal("the wait outside", first.waitAt(OUTER), WaitResult.Woken)
  f.equal("the wait in the handler", inner, WaitResult.Woken)
  f.equal("handlers that ran", handled(), 1)
  f.equal("times that it slept", sleeps(), 2)
  nobodyWaits(f, h)
  f.isWhole(h)
  isInRust(f, h, WAIT)
}
const HANDLERS = "handlers"
const CLOCK = "pause"
/** What a call asks for when it sleeps, by what ends that. */
const WAITS: ReadonlySet<string> = new Set(["wait", "wait_once", "wait_on"])
const MASK = "runtime_proc.signal_mask"
/** With it a program takes a signal whose handler it calls by itself. */
const CLAIMS = "runtime_proc.claim_signal"
/** These two have a budget of their own. */
const OF_HANDLERS: ReadonlySet<string> = new Set([MASK, CLAIMS])
/** So many changes of the mask, or calls of others, are one turn of a program. */
const A_TURN = 256
/** No descriptor, process, clock or kind of anything has this number. */
const UNKNOWN = 9999
/** As a place, it is behind the end of every memory. */
const OUTSIDE = -1
const FIRST_THREAD = 1
/** SIGTSTP, which a program can hold back. The list for programs doesn't have it. */
const STOP_FROM_KEYS = 20
/** Makes a call with this first argument and nothing else, and answers what it asked JavaScript for. */
type Bare = (budget: number, first?: number) => readonly string[]
/** Each call of the part beside a program, by its name. What was there before and the host do nothing. */
async function besideAlone(h: Hand): Promise<Readonly<Record<string, Bare>>> {
  // The one for programs with threads has all of them.
  const { sharedBridge: module } = await bridgesAlone()
  // The names of imports have a dot. The others are no calls.
  const names = WebAssembly.Module.exports(module)
    .filter(({ kind, name }) => kind === "function" && name.includes("."))
    .map(({ name }) => name)
  let said: string[] = []
  const says = (what: string) => (): number => {
    said.push(what)
    // Nobody wakes it, so the call would wait again and again.
    if (WAITS.has(what)) throw new Asleep(what)
    return 0
  }
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {}
  const waits: Record<string, WebAssembly.ImportValue> = {}
  for (const { module: from, name } of WebAssembly.Module.imports(module))
    if (from === "host") waits[name] = says(name === "called" ? HANDLERS : name)
  for (const whole of names) {
    const [from, name] = whole.split(".") as [string, string]
    imports[from] = { ...imports[from], [name]: says("TypeScript") }
  }
  const budget = new WebAssembly.Global({ value: "i32", mutable: true }, 0)
  const memory = threadsMemory()
  const core = h.world.kernel.core as RustCore
  const broken = newBroken()
  const pages = (): number => memory.buffer.byteLength / WASM_PAGE
  core.beside(memory, pages, imports, budget, waits as unknown as Waits, broken).enter(h.task.slot)
  const bare = (whole: string): Bare => {
    const [from, name] = whole.split(".") as [string, string]
    const call = imports[from]![name] as unknown as (...args: readonly unknown[]) => number
    return (most, first = 0) => {
      budget.value = most
      said = []
      // What another call has written here is no argument of this one.
      new Uint8Array(memory.buffer).fill(0)
      // A text becomes a number of whatever type the argument has. Some calls have none.
      const given = Array.from({ length: call.length }, (_, place) =>
        place === 0 ? `${first}` : "0",
      )
      try {
        call(...given)
      } catch (thrown) {
        const error = causeOf({ broken }, thrown)
        if (!(error instanceof Asleep)) throw error
      }
      return said
    }
  }
  return Object.fromEntries(names.map((name) => [name, bare(name)]))
}
/** The next read is of a timer. */
function readsTimer(program: Program, fd: number, bytes = TIMER_BYTES): number | undefined {
  program.list([BUFFER, bytes])
  return program.read(fd)
}
/** How often the timer was due, as the last read brought it. */
const ticksOf = (program: Program): number => Number(program.view.getBigUint64(BUFFER, true))
/** Until when the program sleeps, in milliseconds from now on. */
const sleepsFor = (task: Task): number => task.deadline - performance.now()
/** Time goes on while a test runs. */
const isAbout = (milliseconds: number, wanted: number): boolean =>
  milliseconds > wanted - 10_000 && milliseconds <= wanted
const LOCKED = "/open/a"
const EOVERFLOW = 61
/** So many processes, each with the file open as its first descriptor. */
function lockers(h: Hand, count: number): readonly Program[] {
  const programs = Array.from({ length: count }, () => new Program(h))
  for (const program of programs.slice(1)) program.by = childOf(h, h.task, WORKER)
  for (const program of programs) program.open(LOCKED, Rights.BOTH)
  return programs
}
const [READ, WRITE, NONE_THERE] = [LockMode.READ, LockMode.WRITE, LockMode.NONE]
/** Nothing but the mode is written when no lock is in the way. */
const NO_LOCK = `${NONE_THERE} -1 -1 -1`
/** The first lock of others in the way of a program that would write these bytes. */
function inTheWay(program: Program, start = 0, length = 0): string {
  const errno = program.lock(0, Command.GET, WRITE, start, length)
  return errno === 0 ? program.found : `errno ${errno}`
}

const textOf = (told: Told): string => told.map(([events, fd]) => `${events} of ${fd}`).join()

const FILES = { old: "/open/old", other: "/open/other" } as const
/** The last process that still runs closes a file with a lock. One of a Worker that was told to stop has it too, and `leaves` it. */
function outlivesTheLost(f: Findings, leaves: (world: World, lost: Task) => void): void {
  const h = new Hand(false)
  const program = new Program(h)
  f.equal("open", program.open(LOCKED, Rights.BOTH), 0)
  f.equal("lock", program.flock(0, Flock.EXCLUSIVE), 0)
  const lost = childOf(h, h.task, OTHER)
  const other = new Program(h)
  other.by = childOf(h, h.task, WORKER)
  f.equal("a file of its own", other.open(LOCKED, Rights.BOTH), 0)
  f.equal("close what it shares", other.close(0), 0)
  f.equal("the lock is there", other.flock(1, Flock.SHARED | Flock.NONBLOCK), LockErrno.AGAIN)
  leaves(h.world, lost)
  h.world.kernel.condemn(OTHER)
  f.equal("and still there", other.flock(1, Flock.SHARED | Flock.NONBLOCK), LockErrno.AGAIN)
  onFirstWait(other, () => f.equal("close", program.close(0), 0))
  f.equal("a wait", other.flock(1, Flock.SHARED), 0)
  f.isWhole(h)
  isInRust(f, h, "fd_flock")
  isInRust(f, h, "fd_close")
}
/** Somebody may watch files, as an editor does. Then an end is made in TypeScript, and later calls are in Rust again. */
function endsWatched({ at, words }: World, isWatched: boolean, end: () => void): void {
  const watched = at.base + Head.WATCHED
  words[watched] = Number(isWatched)
  end()
  words[watched] = 0
}
/**
 * Two files that a program with threads has open. The first page of one is only on disk. When a call of its first thread waits
 * for that, another one puts the second file in its place.
 */
function coldInPlaceOfAnother(
  f: Findings,
  h: Hand,
): { program: Program; one: number; two: number; file: ColdFile; waits: () => number } {
  const program = new Program(h)
  const [one, two] = ([FILES.old, FILES.other] as const).map((path, index) => {
    const fd = h.open(path, { flags: Open.CREAT, write: true })
    writes(f, program, fd, [OLD, NEW][index]!)
    f.equal("seek", program.seekTo(fd, 0), 0)
    return fd
  }) as [number, number]
  const other = secondThread(h)
  const file = new ColdFile(h, FILES.old)
  const waits = onFirstWait(program, () => {
    f.isTrue("the thread keeps no file while it waits", kept(h) !== 0)
    f.isTrue("nobody has asked for the page", file.isAsked)
    f.equal("the other file", h.world.by.dup(other, two, one, true, false), one)
    file.answer()
  })
  return { program, one, two, file, waits }
}

function replacement(
  h: Hand,
  sockets: Talker,
  kind: "stream" | "pipe" | "file",
): readonly [number, number] {
  if (kind === "stream") return sockets.pair()
  if (kind === "file") {
    const fd = h.open("/open/swapped", { flags: Open.CREAT, write: true })
    return [fd, fd]
  }
  const { program } = sockets
  program.pipe()
  return [program.view.getUint32(OUT, true), program.view.getUint32(OUT + 4, true)]
}

const cases: Readonly<Record<string, Case>> = {
  "another thread puts a pipe in the place of the one that a read waits for"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    const other = (writer.by = secondThread(h))
    const waits = onFirstWait(reader, () => {
      f.isTrue("the thread keeps no file while it waits", kept(h) !== 0)
      f.equal("the other pipe for the descriptor", h.world.by.dup(other, 2, 0, true, false), 0)
      writes(f, writer, 3, NEW)
      writes(f, writer, 1, OLD)
    })
    reads(f, reader, 0, OLD)
    f.equal("waits", waits(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    reads(f, reader, 0, NEW)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "another thread closes the only reading end while a read waits"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    const other = (writer.by = secondThread(h))
    onFirstWait(reader, () => {
      f.equal("close", h.world.by.close(other, 0), 0)
      writes(f, writer, 1, OLD)
    })
    reads(f, reader, 0, OLD, LITTLE)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("a read afterwards", reader.read(0), Errno.BADF)
    f.isWhole(h)
  },
  "a handler puts a pipe in the place of the one that a read waits for"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    const other = (writer.by = secondThread(h))
    const handled = handles(h, reader, RAN_AND_RESTARTS, () => {
      f.equal("a file that the thread keeps in the handler", kept(h), 0)
      f.equal("the other pipe for the descriptor", h.world.by.dup(other, 2, 0, true, false), 0)
      writes(f, writer, 3, NEW)
    })
    onFirstWait(reader, () => send(h))
    // The call is made again as a whole, so the descriptor counts anew.
    reads(f, reader, 0, NEW)
    f.equal("handlers that ran", handled(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "a handler replaces the waiting datagram before read starts again"(f) {
    for (const kind of ["stream", "pipe", "file"] as const) {
      const h = new Hand(false)
      const sockets = new Talker(f, h)
      const reader = sockets.program
      const fd = sockets.socket(Domain.INET4, SocketType.DGRAM)
      sockets.bind(fd, inet(6000))
      const writer = new Program(h)
      writer.by = secondThread(h)
      const [from, to] = replacement(h, sockets, kind)
      writes(f, writer, to, NEW)
      if (kind === "file") f.equal("rewind", writer.seekTo(from, 0), 0)
      const handled = handles(h, reader, RAN_AND_RESTARTS, () => {
        f.equal("released before handling", kept(h), 0)
        f.equal("dup2", h.world.by.dup(h.task, from, fd, true, false), fd)
      })
      onFirstWait(reader, () => send(h))
      reads(f, reader, fd, NEW)
      f.equal("one handler", handled(), 1)
      f.equal("released after read", kept(h), 0)
      isInRust(f, h, "fd_read")
      f.isWhole(h)
    }
  },
  // The read has waited in all of them, and keeps nothing of the two that are gone.
  "a handler replaces a stream by a datagram socket, and the next one that by a pipe"(f) {
    const h = new Hand(false)
    const sockets = new Talker(f, h)
    const reader = sockets.program
    const [fd] = sockets.pair()
    const datagrams = sockets.socket(Domain.INET4, SocketType.DGRAM)
    sockets.bind(datagrams, inet(6000))
    const writer = new Program(h)
    writer.by = secondThread(h)
    const [from, to] = replacement(h, sockets, "pipe")
    const next = [datagrams, from]
    const handled = handles(h, reader, RAN_AND_RESTARTS, () => {
      f.equal("dup2", h.world.by.dup(h.task, next.shift()!, fd, true, false), fd)
    })
    const waits = onWaits(
      reader,
      () => send(h),
      () => send(h),
      () => {
        f.isTrue("it keeps the pipe", kept(h) !== 0)
        writes(f, writer, to, NEW)
      },
    )
    reads(f, reader, fd, NEW)
    f.equal("handlers", handled(), 2)
    f.equal("waits", waits(), 3)
    f.equal("released after read", kept(h), 0)
    isInRust(f, h, "fd_read")
    f.isWhole(h)
  },
  "a handler puts a pipe in the place before a read sleeps": (f) => replacesEarly(f, false, false),
  "a handler naps and does that": (f) => replacesEarly(f, true, false),
  "a handler naps and does that, in a program with threads": (f) => replacesEarly(f, true, true),
  "a handler naps, and closes the pipe before a read sleeps"(f) {
    const h = new Hand(false)
    const reader = new Program(h)
    reader.pipe()
    handlesEarly(h, reader, true, () => f.equal("close", h.world.by.close(h.task, 0), 0))
    reader.list([BUFFER, LITTLE])
    f.equal("read", reader.read(0), Errno.BADF)
    f.isWhole(h)
  },
  "a handler naps and ends a read, and the next one sleeps until it is woken"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    handlesEarly(h, reader, true, () => {}, RAN)
    reader.list([BUFFER, LITTLE])
    f.equal("the read that a handler ends", reader.read(0), Errno.INTR)
    const waits = onFirstWait(reader, () => writes(f, writer, 1, OLD))
    reads(f, reader, 0, OLD)
    f.equal("waits", waits(), 1)
    f.isWhole(h)
  },
  "a handler without SA_RESTART ends a read that waits"(f) {
    const h = new Hand(false)
    const reader = new Program(h)
    reader.pipe()
    secondThread(h)
    const handled = handles(h, reader, RAN)
    onFirstWait(reader, () => send(h))
    reader.list([BUFFER, LITTLE])
    f.equal("read", reader.read(0), Errno.INTR)
    f.equal("its count", reader.moved, undefined)
    f.equal("handlers that ran", handled(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "a read that is stopped while it waits ends for a handler, and leaves what came meanwhile"(f) {
    for (const answer of [RAN, RAN_AND_RESTARTS]) {
      const h = new Hand(false)
      const [reader, writer] = [new Program(h), new Program(h)]
      reader.pipe()
      const child = (writer.by = childOf(h, h.task, WORKER))
      const { kernel } = h.world
      const { slot } = h.task
      // A stop for the whole group is Rust's, which counts them. One for a process alone would be TypeScript's. The writer goes on.
      setpgid(h, child.pid, child.pid)
      const group = kernel.proc(slot, P.Group)
      const handled = handles(h, reader, answer)
      onFirstWait(reader, () => {
        h.world.signals.killGroup(group, Signal.STOP)
        send(h)
        writes(f, writer, 1, OLD)
        f.isTrue("it is not stopped", kernel.isStopped(slot))
        h.world.signals.killGroup(group, Signal.CONT)
      })
      reader.list([BUFFER, LITTLE])
      if (answer === RAN) f.equal("the read that was stopped", reader.read(0), Errno.INTR)
      reads(f, reader, 0, OLD)
      f.equal("handlers that ran", handled(), 1)
      f.equal("a file that the thread still keeps", kept(h), 0)
      f.isWhole(h)
      isInRust(f, h, "fd_read")
    }
  },
  "a read that nobody stops gets what came before the handler runs"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    writer.by = childOf(h, h.task, WORKER)
    const handled = handles(h, reader, RAN)
    onFirstWait(reader, () => {
      send(h)
      writes(f, writer, 1, OLD)
    })
    reads(f, reader, 0, OLD)
    f.equal("handlers that ran", handled(), 1)
    f.isWhole(h)
  },
  "programs that read one pipe are woken in turns, so that each gets something"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [reader, writer, first] = [new Program(h), new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    for (const program of [reader, first]) program.list([BUFFER, PIPE_BYTES])
    const readers = Array.from({ length: 3 }, () => childOf(h, h.task, WORKER))
    let woken: number[] = []
    kernel.onWake = (slot) => void woken.push(slot)
    const nextToRead = (): number => {
      for (const by of readers) {
        reader.by = by
        f.equal("a read of the empty pipe", reader.read(0), undefined)
      }
      // One that is woken alone takes nobody's turn.
      f.equal("a read of the other pipe", first.read(2), undefined)
      writes(f, writer, 3, NEW)
      reads(f, first, 2, NEW)
      woken = []
      writes(f, writer, 1, OLD)
      f.equal("readers that were woken", woken.length, readers.length)
      reader.by = readers.find(({ slot }) => slot === woken[0])
      reads(f, reader, 0, OLD)
      return readers.indexOf(reader.by!)
    }
    f.equal("who reads", Array.from({ length: 5 }, nextToRead).join(), "0,1,2,0,1")
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "programs that another Worker has woken together go on in turns"(f) {
    const { kernel } = new Hand(false).world
    const row = WORKER_BASE + kernel.worker * W.WORDS + W.Woken
    const [low, high] = [1 << 1, 1 << 30]
    const nextToGoOn = (): string => {
      const told: number[] = []
      kernel.words[row] = low | high
      kernel.words[row + 1] = low
      kernel.takeWoken((slot) => void told.push(slot))
      // One that is woken alone takes nobody's turn.
      kernel.words[row] = low
      kernel.takeWoken((slot) => void f.equal("the one alone", slot, 1))
      return told.join()
    }
    f.equal(
      "who goes on",
      Array.from({ length: 4 }, nextToGoOn).join("; "),
      "1,30,33; 30,33,1; 33,1,30; 1,30,33",
    )
  },
  "a full stack that cuts short what one woken program does leaves the others"(f) {
    const { kernel } = new Hand(false).world
    const row = WORKER_BASE + kernel.worker * W.WORDS + W.Woken
    kernel.words[row] = (1 << 1) | (1 << 30)
    kernel.words[row + 1] = 1 << 1
    let isCut = false
    try {
      kernel.takeWoken(() => {
        throw new RangeError("the stack is full")
      })
    } catch {
      isCut = true
    }
    f.isTrue("it says so", isCut)
    const told: number[] = []
    kernel.takeWoken((slot) => void told.push(slot))
    f.equal("those that are left", told.join(), "30,33")
  },
  "a Worker has an end of its woken programs while another one keeps waking them"(f) {
    const { kernel } = new Hand(false).world
    const row = WORKER_BASE + kernel.worker * W.WORDS + W.Woken
    kernel.words[row] = 1 << 1
    let told = 0
    kernel.takeWoken(() => {
      kernel.words[row]! |= 1 << 1
      told++
    })
    // The search comes back to where it began, so it finds that one again.
    f.isTrue(`it was told ${told} times`, told > 1 && told <= kernel.at.maskWords * 32)
    f.isTrue("and what came last is still there", kernel.words[row] !== 0)
  },
  "at no moment has a program run for longer than all Workers"(f) {
    const { h, steps } = watched()
    const { kernel } = h.world
    const { slot } = h.task
    const looks: boolean[] = []
    const look = (): void => {
      const ranMs = kernel.timeOf(slot, true) / TIME_UNITS
      looks.push(ranMs <= kernel.ranIn(kernel.worker))
    }
    steps.before = look
    for (const ms of [1, 2, 3]) kernel.ran(slot, ms * TIME_UNITS, 1)
    look()
    f.isTrue(`it was so all ${looks.length} times`, !looks.includes(false))
    if (chosen === Core.CHECKED) f.isTrue("there are looks in between", looks.length > 3)
  },
  "a time that needs another byte leaves what another Worker writes beside it meanwhile"(f) {
    const { h, steps } = watched()
    const { kernel } = h.world
    const { slot } = h.task
    const row = PROC_BASE + slot * P.WORDS
    /** The other Worker writes before the step `at`, if there is one. Answers how many there were. */
    const countWith = (at: number): number => {
      kernel.words[row + P.Cpu] = kernel.words[row + P.LongTimes] = 0
      let count = 0
      steps.before = () => {
        if (count++ === at) Atomics.or(kernel.words, row + P.LongTimes, OTHER_TIMES)
      }
      kernel.ran(slot, LONG_RUN)
      steps.before = () => {}
      const others = kernel.words[row + P.LongTimes]! & OTHER_TIMES
      f.equal(`the time, step ${at}`, kernel.timeOf(slot, false), LONG_RUN)
      f.equal(`beside it, step ${at}`, others, at < count ? OTHER_TIMES : 0)
      return count
    }
    let all = 1
    for (let at = 0; at < all; at++) all = countWith(at)
    // The Worker's time, that of the thread, and a look at the bytes before they change.
    if (chosen === Core.CHECKED) f.isTrue(`${all} steps`, all > 3)
  },
  "a read gets the bytes that it was woken for, before a handler that reads the same pipe"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    let found: number | undefined
    const handled = handles(h, reader, RAN, () => {
      const outside = reader.bytes.slice()
      h.world.by.setFlags(h.task, 0, FdFlag.NONBLOCK)
      found = reader.read(0)
      h.world.by.setFlags(h.task, 0, 0)
      reader.bytes.set(outside)
    })
    const waits = onFirstWait(reader, () => {
      writes(f, writer, 1, OLD)
      send(h)
    })
    reads(f, reader, 0, OLD)
    f.equal("waits", waits(), 1)
    f.equal("handlers that ran", handled(), 1)
    f.equal("what is left for the handler", found, Errno.AGAIN)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "a handler jumps out of a read that waits, and one of another pipe follows"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    writer.by = secondThread(h)
    jumpsOut(f, h, reader, () => {
      reader.list([BUFFER, LITTLE])
      reader.read(0)
    })
    writes(f, writer, 1, OLD)
    writes(f, writer, 3, NEW)
    reads(f, reader, 2, NEW)
    f.equal("a file that the thread still keeps", kept(h), 0)
    reads(f, reader, 0, OLD)
    f.isWhole(h)
  },
  "a handler is due when a write and a read come, and they are made first"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    let moved: number | undefined
    const handled = handles(h, program, RAN, () => void (moved = program.moved))
    send(h)
    writes(f, program, 1, OLD)
    f.equal("handlers that ran after the write", handled(), 1)
    f.equal("the count that the handler finds", moved, LITTLE)
    f.equal("the count after it", program.moved, LITTLE)
    send(h)
    reads(f, program, 0, OLD)
    f.equal("handlers that ran after the read", handled(), 2)
    f.isWhole(h)
    isInRust(f, h, "fd_write")
    isInRust(f, h, "fd_read")
  },
  "another thread puts a file in the place of the one that a read asks the disk for"(f) {
    const h = new Hand(true)
    const { program, one, two, file, waits } = coldInPlaceOfAnother(f, h)
    reads(f, program, one, OLD)
    f.equal("waits", waits(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("the question afterwards", file.state, LoadState.NONE)
    f.equal("seek", program.seekTo(two, 0), 0)
    reads(f, program, one, NEW)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "another thread puts a file in the place of the one that a write asks the disk for"(f) {
    const h = new Hand(true)
    const { program, one, file, waits } = coldInPlaceOfAnother(f, h)
    program.fill(WRITTEN)
    program.list([BUFFER, LITTLE / 2])
    f.equal("write", program.write(one), 0)
    f.equal("its count", program.moved, LITTLE / 2)
    f.equal("waits", waits(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("the question afterwards", file.state, LoadState.NONE)
    isInRust(f, h, "fd_write")
    const half = (byte: number): string => `${byte},`.repeat(LITTLE / 2)
    const contentOf = (path: string): string => {
      program.list([BUFFER, LITTLE])
      f.equal(`read of ${path}`, program.read(h.open(path)), 0)
      return `${program.bytes.subarray(BUFFER, BUFFER + LITTLE).join()},`
    }
    f.equal("the file that was open", contentOf(FILES.old), half(WRITTEN) + half(OLD))
    f.equal("the other one", contentOf(FILES.other), half(NEW) + half(NEW))
    f.isWhole(h)
  },
  // Linux doesn't interrupt such a wait, so no program expects a part of a file, or `EINTR`.
  "a handler without SA_RESTART runs while a call waits for the disk, and the call goes on"(f) {
    const PAGE = 4096
    const PAGES = 4
    const read = (program: Program, fd: number): number | undefined => program.read(fd)
    const write = (program: Program, fd: number): number | undefined => program.write(fd)
    for (const [name, call, cold] of [
      ["read", read, 0],
      ["read", read, PAGES - 1],
      ["write", write, 0],
    ] as const) {
      const h = new Hand(true)
      const program = new Program(h)
      const fd = h.open("/open/cold", { flags: Open.CREAT, write: true })
      program.fill(OLD)
      program.list([BUFFER, PAGES * PAGE])
      f.equal("the file", program.write(fd), 0)
      // TypeScript has made that long write.
      if (h.world.kernel.core instanceof CheckedCore) h.world.kernel.core.tally.clear()
      const file = new ColdFile(h, "/open/cold", cold)
      const handled = handles(h, program, RAN)
      const isAsked = (): void =>
        f.isTrue(`${name}: nobody has asked for page ${cold}`, file.isAsked)
      const waits = onWaits(
        program,
        () => {
          isAsked()
          send(h)
        },
        () => {
          isAsked()
          file.answer()
        },
      )
      // It begins in the middle of the first page, so a write needs what that one has.
      const count = (cold === 0 ? 1 : PAGES) * PAGE - 2 * LITTLE
      f.equal("seek", program.seekTo(fd, LITTLE), 0)
      program.fill(NEW)
      program.list([BUFFER, LITTLE], [BUFFER, count - LITTLE])
      const what = `${name} that waits for page ${cold}`
      f.equal(what, call(program, fd), 0)
      f.equal(`${what}, its count`, program.moved, count)
      f.equal(`${what}, its waits`, waits(), 2)
      f.equal(`${what}, handlers that ran`, handled(), 1)
      const byte = name === "read" ? OLD : NEW
      const other = program.bytes.subarray(BUFFER, BUFFER + count - LITTLE)
      f.isTrue(
        `${what}, its bytes`,
        other.every((one) => one === byte),
      )
      f.equal("a file that the thread still keeps", kept(h), 0)
      f.isWhole(h)
      isInRust(f, h, `fd_${name}`)
    }
  },
  "a call that saves waits for the disk, and a handler without SA_RESTART does not end it"(f) {
    for (const [name, save] of Object.entries(SAVES))
      for (const errno of [0, Errno.IO]) {
        const h = new Hand(true)
        const program = new Program(h)
        const { store: w } = h.world
        const fd = h.open("/open/saved", { flags: Open.CREAT, write: true })
        writes(f, program, fd, OLD)
        const handled = handles(h, program, RAN)
        const asked = (): number => w[Head.SYNC_WANT]! - w[Head.SYNC_DONE]!
        const waits = onWaits(
          program,
          () => {
            f.equal(`${name}: how often somebody has asked`, asked(), 1)
            send(h)
          },
          () => {
            f.equal(`${name}: how often somebody has asked by then`, asked(), 1)
            answersSaves(f, h, errno)
          },
        )
        const want = name === "sync" ? 0 - errno : errno
        f.equal(`${name} that ends with ${errno}`, save(program, fd), want)
        f.equal(`${name}, its waits`, waits(), 2)
        f.equal(`${name}, handlers that ran`, handled(), 1)
        f.isWhole(h)
        isInRust(f, h, name)
      }
  },
  // The browser may have cleared the site's data, and then what was saved is gone.
  "a call that saves waits while nobody knows whether the file is still the site's, although everything is saved"(
    f,
  ) {
    for (const [name, save] of Object.entries(SAVES)) {
      const h = new Hand(true)
      const program = new Program(h)
      const { store: w } = h.world
      const fd = h.open(SAVED, { flags: Open.CREAT, write: true })
      allSaved(h)
      const waitsAfter = (doubts: number): number => {
        const waits = onWaits(program, () => {
          w[Head.DOUBTS_SETTLED] = w[Head.FILE_DOUBTS]!
          w[Head.SYNC_DONE] = w[Head.SYNC_WANT]!
          h.world.wakes.diskAnswered()
        })
        w[Head.FILE_DOUBTS]! += doubts
        f.equal(`${name} after ${doubts} doubts`, save(program, fd), 0)
        return waits()
      }
      // The third one finds a doubt that was looked into, and then another.
      f.equal(`${name}, its waits`, [0, 1, 2, 0].map(waitsAfter).join(), "0,1,1,0")
      f.isWhole(h)
      isInRust(f, h, name)
    }
  },
  // Nobody wakes a call for what was over before it could wait.
  "the disk has saved everything before a call can wait for that"(f) {
    const h = new Hand(true)
    const program = new Program(h)
    const { store: w } = h.world
    const fd = h.open("/open/saved", { flags: Open.CREAT, write: true })
    writes(f, program, fd, OLD)
    w[Head.SYNC_DONE] = w[Head.SYNC_WANT]! + 1
    f.equal("fd_sync", program.sync(fd), 0)
    f.isWhole(h)
  },
  "a write to a file with O_SYNC waits once for the disk, however long it is"(f) {
    const [PIECES_OF_THE_STAGE, STEPS] = [20_000, 150_000]
    // Only Rust offers `fd_pwrite` to a program that didn't ask for it.
    const places = chosen === Core.TYPESCRIPT ? [undefined] : [undefined, 0]
    for (const flag of [FdFlag.SYNC, FdFlag.DSYNC, FdFlag.RSYNC])
      for (const bytes of [LITTLE, PIECES_OF_THE_STAGE, STEPS])
        for (const place of places) {
          const h = new Hand(true)
          const program = new Program(h, 4)
          const fd = opensSaving(h, flag)
          const waits = onFirstWait(program, () => answersSaves(f, h))
          program.list([BUFFER, bytes])
          const what = `${bytes} bytes with flag ${flag}, ${place ?? "at the position"}`
          const errno = place === undefined ? program.write(fd) : program.writeAt(fd, place)
          f.equal(what, errno, 0)
          f.equal(`${what}, the count`, program.moved, bytes)
          f.equal(`${what}, the waits`, waits(), 1)
          f.isWhole(h)
          isInRust(f, h, place === undefined ? "fd_write" : "fd_pwrite")
        }
  },
  "a write with O_SYNC says why its bytes are not saved, and the next one is a new one"(f) {
    const h = new Hand(true)
    const program = new Program(h)
    const fd = opensSaving(h, FdFlag.SYNC)
    const handled = handles(h, program, RAN)
    program.list([BUFFER, LITTLE])
    for (const errno of [Errno.IO, Errno.NOSPC, 0]) {
      // The handler runs, and the call waits on.
      const waits = onWaits(
        program,
        () => send(h),
        () => answersSaves(f, h, errno),
      )
      f.equal(`the disk says ${errno}`, program.write(fd), errno)
      f.equal(`the disk says ${errno}, the count`, program.moved, errno === 0 ? LITTLE : undefined)
      f.equal(`the disk says ${errno}, the waits`, waits(), 2)
    }
    f.equal("handlers that ran", handled(), 3)
    // As on Linux, the file has what could not be saved.
    f.equal("its size", h.look(SAVED).size, 3 * LITTLE)
    f.isWhole(h)
    isInRust(f, h, "fd_write")
  },
  "a write with O_SYNC waits on for its own bytes after a handler has written something else"(f) {
    const h = new Hand(true)
    const [program, other] = [new Program(h), new Program(h)]
    const [fd, plain] = [opensSaving(h, FdFlag.SYNC), h.open("/open/a", { write: true })]
    const handled = handles(h, program, RAN, () => {
      other.list([BUFFER, 3 * LITTLE])
      f.equal("the write of the handler", other.write(plain), 0)
      f.equal("the write of the handler, the count", other.moved, 3 * LITTLE)
    })
    const waits = onWaits(
      program,
      () => send(h),
      () => answersSaves(f, h),
    )
    program.list([BUFFER, LITTLE])
    f.equal("the write", program.write(fd), 0)
    f.equal("the write, the count", program.moved, LITTLE)
    f.equal("the write, the waits", waits(), 2)
    f.equal("handlers that ran", handled(), 1)
    f.equal("its size", h.look(SAVED).size, LITTLE)
    f.isWhole(h)
    isInRust(f, h, "fd_write")
  },
  "a write with O_SYNC of nothing does not wait"(f) {
    const h = new Hand(true)
    // A write that waits has no answer here.
    const program = new Program(h)
    const [fd, plain] = [opensSaving(h, FdFlag.SYNC), h.open("/open/a", { write: true })]
    program.list([BUFFER, LITTLE])
    f.equal("a file without the flag", program.write(plain), 0)
    program.list([BUFFER, 0])
    f.equal("nothing", program.write(fd), 0)
    f.equal("nothing, the count", program.moved, 0)
    f.isWhole(h)
  },
  "a write with O_SYNC to a file in memory does not wait"(f) {
    const h = new Hand(true)
    const program = new Program(h)
    h.world.root.mount("/open/d")
    const inMemory = opensSaving(h, FdFlag.SYNC, "/open/d/file")
    program.list([BUFFER, LITTLE])
    f.equal("a file in memory", program.write(inMemory), 0)
    f.equal("a file in memory, the count", program.moved, LITTLE)
    f.isWhole(h)
  },
  "a handler is due, and runs before a call comes back"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const { size: bytes } = h.look("/etc/passwd")
    let found: unknown
    let look = (): unknown => undefined
    const handled = handles(h, program, RAN, () => void (found = look()))
    const has = (what: string, want: number, call: () => number | undefined): void => {
      const before = handled()
      send(h)
      f.equal(what, call(), want)
      f.equal(`handlers that ran before ${what} came back`, handled() - before, 1)
    }
    look = () => program.view.getUint32(OUT + 4, true)
    has("pipe2", 0, () => program.pipe())
    f.equal("the second end that the handler finds", found, 1)
    look = () => program.size
    has("stat", 0, () => program.stat("/etc/passwd"))
    f.equal("the size that the handler finds", found, bytes)
    look = () => h.world.by.close(h.task, 5)
    has("dup", 5, () => program.dup(1, 5))
    f.equal("close of the copy in the handler", found, 0)
    look = () => undefined
    has("close", 0, () => program.close(1))
    has("close of nothing", Errno.BADF, () => program.close(1))
    has("stat of nothing", Errno.NOENT, () => program.stat("/none"))
    const epoll = new Watching(h).create()
    has("a close that TypeScript makes", 0, () => program.close(epoll))
    has("signal_mask", 0, () => program.mask(MaskChange.Block, 0n))
    f.isWhole(h)
  },
  "a handler ends a wait with another mask, and the own one is back"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const mask = (): number => h.world.kernel.proc(h.task.slot, P.Blocked)
    let inHandler: number | undefined
    // `SA_RESTART` does nothing for this wait.
    const handled = handles(h, program, RAN_AND_RESTARTS, () => void (inHandler = mask()))
    program.mask(MaskChange.Block, bitOf(Signal.INT) | bitOf(Signal.TERM))
    const own = mask()
    const waits = onFirstWait(program, () => send(h))
    f.equal("the wait", program.suspend(bitOf(Signal.TERM)), -Errno.INTR)
    f.equal("times that it slept", waits(), 1)
    f.equal("handlers that ran", handled(), 1)
    f.equal("the mask in the handler", inHandler, 1 << Signal.TERM)
    f.equal("the mask after it", mask(), own)
    f.isWhole(h)
    isInRust(f, h, "sigsuspend")
  },
  "a handler jumps out of a wait with another mask, and that wait is over"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const mask = (): number => h.world.kernel.proc(h.task.slot, P.Blocked)
    program.mask(MaskChange.Block, bitOf(Signal.INT) | bitOf(Signal.TERM))
    jumpsOut(f, h, program, () => program.suspend(bitOf(Signal.TERM)))
    f.equal("a wait that goes on", h.world.kernel.proc(h.task.slot, P.Suspended), 0)
    f.equal("the mask where it lands", mask(), 1 << Signal.TERM)
    program.mask(MaskChange.Set, bitOf(Signal.INT))
    f.equal("the one that the program sets", mask(), 1 << Signal.INT)
    f.isWhole(h)
  },
  "a signal that was held back ends a wait whose mask lets it in"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const handled = handles(h, program, RAN)
    program.mask(MaskChange.Block, bitOf(Signal.INT) | bitOf(Signal.TERM))
    f.equal("signals that wait at first", program.pending(), 0n)
    send(h)
    f.equal("signals that wait", program.pending(), bitOf(Signal.INT))
    f.equal("handlers that ran before the wait", handled(), 0)
    f.equal("the wait", program.suspend(0n), -Errno.INTR)
    f.equal("handlers that ran", handled(), 1)
    f.equal("signals that wait in the end", program.pending(), 0n)
    f.isWhole(h)
    isInRust(f, h, "sigsuspend")
    isInRust(f, h, "signal_pending")
  },
  "a wait whose mask has another length is refused"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const mask = (): number => h.world.kernel.proc(h.task.slot, P.Blocked)
    const handled = handles(h, program, RAN)
    program.mask(MaskChange.Block, bitOf(Signal.INT))
    const own = mask()
    // It would end a wait that lets it in.
    send(h)
    for (const bytes of [1, 7, 9, 16, -8]) {
      f.equal(`the wait with ${bytes} bytes`, program.suspend(0n, bytes), -Errno.INVAL)
      f.equal(`the mask after ${bytes} bytes`, mask(), own)
    }
    f.equal("handlers that ran", handled(), 0)
    f.equal("signals that wait", program.pending(), bitOf(Signal.INT))
    f.isWhole(h)
    isInRust(f, h, "sigsuspend")
  },
  "a program doesn't hear that pthread_cancel's signal waits"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.mask(MaskChange.Block, 1n << BigInt(LIBC_CANCEL - 1))
    signal(h, LIBC_CANCEL, SignalMode.HANDLE)
    threadKill(h, FIRST_THREAD, LIBC_CANCEL)
    f.isTrue("it waits", (h.world.kernel.proc(h.task.slot, P.Pending) & 1) === 1)
    f.equal("signals that wait", program.pending(), 0n)
    f.isWhole(h)
    isInRust(f, h, "signal_pending")
  },
  "what waits for a process stays with it when its next program begins"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const { kernel } = world
    world.signals.changeMask(task.slot, MaskChange.Block, 1 << Signal.INT)
    kill(h, task.pid, Signal.INT)
    const second = thread(h, task, true)
    h.world.programs.replace(second, START, NEXT)
    for (const slot of [second, task.slot]) endProcess(kernel, slot, kernel.exitOf(slot))
    f.equal("the program that begins", kernel.proc(task.slot, P.Job), Job.Exec)
    const [own, shared] = [kernel.proc(task.slot, P.Pending), kernel.proc(task.slot, P.Shared)]
    f.equal("what waits for the program", own | shared, 1 << Signal.INT)
    // TypeScript notes it for the only thread, which says the same to a program.
    if (chosen !== Core.TYPESCRIPT) f.equal("what waits for the thread alone", own, 0)
    f.isWhole(h)
  },
  "cancellation before a masked wait ends it but a mask change still runs"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const handled = handles(h, program, RAN | NO_RESTART)
    const mask = bitOf(Signal.INT)
    send(h)
    f.equal("cancelled wait", program.suspend(mask), -Errno.INTR)
    f.equal("mask unchanged", maskOf(h), 0n)
    send(h)
    f.equal("change", program.mask(MaskChange.Block, mask), 0)
    f.equal("mask before the change", program.oldMask, 0n)
    f.equal("new mask", maskOf(h), mask)
    f.equal("one handler per call", handled(), 2)
    isInRust(f, h, "sigsuspend")
    isInRust(f, h, "signal_mask")
    f.isWhole(h)
  },
  // Elsewhere it would have interrupted the program before the call. The wait would hold it back as long as it lasts.
  "a signal that has come is handled before a wait that holds it back"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const handled = handles(h, program, RAN)
    let atWait: number | undefined
    program.onPark = () => {
      atWait ??= handled()
      throw new Asleep("it waits")
    }
    send(h)
    f.equal("the wait", program.suspend(bitOf(Signal.INT)), undefined)
    f.equal("handlers that ran before it slept", atWait, 1)
  },
  // The signal comes while it is stopped. Elsewhere its handler runs when the program goes on, before the next call.
  "a program that is stopped handles what comes before a wait that holds it back"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const handled = handles(h, program, RAN)
    const { calls, kernel } = h.world
    const { pid, slot } = h.task
    h.world.signals.kill(pid, Signal.STOP)
    // Here a Worker rests for as long as its program is stopped.
    calls.spent = () => {
      if (!kernel.isStopped(slot)) return false
      send(h)
      h.world.signals.kill(pid, Signal.CONT)
      return false
    }
    let atWait: number | undefined
    program.onPark = () => {
      atWait ??= handled()
      throw new Asleep("it waits")
    }
    f.equal("the wait", program.suspend(bitOf(Signal.INT)), undefined)
    f.equal("handlers that ran before it slept", atWait, 1)
  },
  "a mask that lets a signal in runs its handler when it comes back"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const [INT, TERM] = [bitOf(Signal.INT), bitOf(Signal.TERM)]
    let inHandler: bigint | undefined
    const handled = handles(h, program, RAN, () => void (inHandler = maskOf(h)))
    f.equal("a mask for both", program.mask(MaskChange.Block, INT | TERM), 0)
    send(h)
    f.equal("a mask that lets it in", program.mask(MaskChange.Unblock, INT), 0)
    f.equal("the one before that", program.oldMask, INT | TERM)
    f.equal("handlers that ran", handled(), 1)
    f.equal("the mask in the handler", inHandler, TERM)
    f.isWhole(h)
    isInRust(f, h, "signal_mask")
  },
  "a signal that has come is handled before a mask that holds it back"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const [INT, TERM] = [bitOf(Signal.INT), bitOf(Signal.TERM)]
    let inHandler: bigint | undefined
    const handled = handles(h, program, RAN, () => {
      inHandler = maskOf(h)
      program.maskToCome = TERM
    })
    send(h)
    f.equal("a mask that holds it back", program.mask(MaskChange.Block, INT), 0)
    f.equal("handlers that ran", handled(), 1)
    f.equal("the mask in the handler", inHandler, 0n)
    f.equal("the mask that the handler has put there", maskOf(h), TERM)
    f.isWhole(h)
    isInRust(f, h, "signal_mask")
  },
  // The C library holds signals back for a moment of its own, and no handler may run in there.
  "a quiet mask holds back a signal that has come, and its handler runs afterwards"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const INT = bitOf(Signal.INT)
    const handled = handles(h, program, RAN)
    send(h)
    f.equal("a quiet mask", program.mask(MaskChange.Block | NO_DISPATCH, INT), 0)
    f.equal("the one before that", program.oldMask, 0n)
    f.equal("handlers that ran", handled(), 0)
    f.equal("the mask", maskOf(h), INT)
    f.equal("signals that wait", program.pending(), INT)
    f.equal("a mask that lets it in", program.mask(MaskChange.Unblock, INT), 0)
    f.equal("handlers that ran afterwards", handled(), 1)
    f.isWhole(h)
    isInRust(f, h, "signal_mask")
  },
  "a program that leaves a signal for later gets its mask"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const INT = bitOf(Signal.INT)
    h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    let asked = 0
    program.place.seat.dispatch = () => {
      asked++
      return 0
    }
    send(h)
    f.equal("a mask that holds it back", program.mask(MaskChange.Block, INT), 0)
    f.isTrue("nobody asked for the handler", asked > 0)
    f.equal("the mask", maskOf(h), INT)
    f.equal("signals that wait", program.pending(), INT)
    f.isWhole(h)
    isInRust(f, h, "signal_mask")
  },
  "a mask that lets a signal in that nobody handles ends the program"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const TERM = bitOf(Signal.TERM)
    f.equal("a mask for it", program.mask(MaskChange.Block, TERM), 0)
    h.world.signals.kill(h.task.pid, Signal.TERM)
    let end: unknown
    try {
      program.mask(MaskChange.Set, 0n)
    } catch (error) {
      end = error
    }
    f.isTrue("the program goes on", end === LEAVE)
    f.equal("the signal that ends it", h.world.kernel.proc(h.task.slot, P.Kill), Signal.TERM)
    isInRust(f, h, "signal_mask")
  },
  "a stop holds before the mask that lets it in comes back"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const { calls, kernel } = h.world
    // Such a stop holds only where a parent in another group can let it go on.
    const child = childOf(h, h.task, WORKER)
    const { pid, slot } = child
    setpgid(h, pid, pid)
    program.by = child
    program.mask(MaskChange.Block, bitOf(STOP_FROM_KEYS))
    h.world.signals.kill(pid, STOP_FROM_KEYS)
    let rests = 0
    calls.spent = () => {
      if (!kernel.isStopped(slot)) return false
      rests++
      h.world.signals.kill(pid, Signal.CONT)
      return false
    }
    f.equal("the change of the mask", program.mask(MaskChange.Unblock, bitOf(STOP_FROM_KEYS)), 0)
    f.equal("rests before it came back", rests, 1)
    f.isWhole(h)
    isInRust(f, h, "signal_mask")
  },
  "a stop that comes between two calls holds before the next one comes back"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const { calls, kernel } = h.world
    const child = childOf(h, h.task, WORKER)
    program.by = child
    let rests = 0
    calls.spent = () => {
      if (!kernel.isStopped(child.slot)) return false
      rests++
      h.world.signals.kill(child.pid, Signal.CONT)
      return false
    }
    f.equal("a call", program.pipe(), 0)
    f.equal("rests in it", rests, 0)
    h.world.signals.kill(child.pid, Signal.STOP)
    f.equal("the next call", program.pipe(), 0)
    f.equal("rests before it came back", rests, 1)
    f.isWhole(h)
    isInRust(f, h, "pipe2")
  },
  "a wait without a mask has the one of the thread"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const handled = handles(h, program, RAN)
    program.mask(MaskChange.Block, bitOf(Signal.TERM))
    const { kernel } = h.world
    let atWait: number | undefined
    onFirstWait(program, () => {
      atWait = kernel.proc(h.task.slot, P.Blocked)
      send(h)
    })
    f.equal("the wait", program.suspend(), -Errno.INTR)
    f.equal("handlers that ran", handled(), 1)
    f.equal("the mask while it waits", atWait, 1 << Signal.TERM)
    f.isWhole(h)
    isInRust(f, h, "sigsuspend")
  },
  "a program ends in a wait whose mask lets the end in"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.mask(MaskChange.Block, bitOf(Signal.TERM))
    h.world.signals.kill(h.task.pid, Signal.TERM)
    let end: unknown
    try {
      program.suspend(0n)
    } catch (error) {
      end = error
    }
    f.isTrue("the program goes on", end === LEAVE)
    f.equal("the signal that ends it", h.world.kernel.proc(h.task.slot, P.Kill), Signal.TERM)
  },
  "a wait for a signal takes one that is held back, and no other"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const { pid } = h.task
    program.mask(MaskChange.Block, bitOf(Signal.INT) | bitOf(Signal.TERM))
    kill(h, pid, Signal.TERM)
    const waits = onFirstWait(program, () => send(h))
    f.equal("the wait", program.takeSignal(bitOf(Signal.INT)), 0)
    f.equal("what it took", program.taken.join(), [Signal.INT, 0, 0, 0].join())
    f.equal("times that it slept", waits(), 1)
    f.equal("signals that still wait", program.pending(), bitOf(Signal.TERM))
    f.equal("a wait that asks nothing", program.takeSignal(bitOf(Signal.TERM), 0n, false), 0)
    f.equal("what it says", program.taken.join(), [Signal.TERM, -1, -1, -1].join())
    f.isWhole(h)
    isInRust(f, h, TAKE)
  },
  "a wait for a signal hears which child has ended, and how"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.mask(MaskChange.Block, bitOf(Signal.CHLD))
    const child = childOf(h, h.task)
    h.world.processes.end(child.slot, EXITED_WITH_3)
    f.equal("the wait", program.takeSignal(bitOf(Signal.CHLD)), 0)
    f.equal("the child", program.taken.join(), [Signal.CHLD, ChildCode.EXITED, child.pid, 3].join())
    f.isWhole(h)
    isInRust(f, h, TAKE)
  },
  "a program learns which handler is due, and who sent the signal"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const { task, world } = h
    const { kernel } = world
    const nothing = [0, -1, -1, -1]
    const takes = (what: string, told: readonly number[]): void => {
      f.equal(what, program.claimSignal(), told[0])
      f.equal(`what ${what} says`, program.taken.join(), told.join())
    }
    for (const signal of [Signal.INT, Signal.CHLD, LIBC_CANCEL])
      world.by.setSignal(task, signal, SignalMode.HANDLE)
    takes("nothing", nothing)
    const child = childOf(h, task)
    thread(h, task, true)
    endProcess(kernel, child.slot, EXITED_WITH_3)
    kill(h, task.pid, Signal.INT)
    for (const signal of [Signal.INT, LIBC_CANCEL]) threadKill(h, 1, signal)
    const partial = program.bytes.length - 1
    f.equal(
      "a partial record leaves the signal pending",
      program.claimSignal(partial),
      -Errno.FAULT,
    )
    const own = [FROM_THREAD, task.pid, 0]
    takes("the thread's own cancel", [LIBC_CANCEL, ...own])
    const isAsked = world.calls.handling(task)
    takes("the thread's own signal", [Signal.INT, ...own])
    f.equal("whether that one asks the program to end", isAsked(), true)
    f.equal("what it has taken for its process", kernel.proc(task.slot, P.Taken), 0)
    takes("the one of the process", [Signal.INT, 0, 0, 0])
    f.equal("what it has taken for its process then", kernel.proc(task.slot, P.Taken), Signal.INT)
    const isAskedAgain = world.calls.handling(task)
    takes("the end of a child", [Signal.CHLD, ChildCode.EXITED, child.pid, 3])
    f.equal("whether that one asks the program to end", isAskedAgain(), false)
    takes("nothing any more", nothing)
    f.equal("what it has taken at last", kernel.proc(task.slot, P.Taken), 0)
    f.isWhole(h)
    f.equal("a bad address", program.claimSignal(program.bytes.length), -Errno.FAULT)
    isInRust(f, h, CLAIM)
  },
  "a handler for another signal ends a wait for one"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    // `SA_RESTART` does nothing for this wait.
    const handled = handles(h, program, RAN_AND_RESTARTS)
    const waits = onFirstWait(program, () => send(h))
    f.equal("the wait", program.takeSignal(bitOf(Signal.TERM)), -Errno.INTR)
    f.equal("handlers that ran", handled(), 1)
    f.equal("times that it slept", waits(), 1)
    f.isWhole(h)
    isInRust(f, h, TAKE)
  },
  "a wait for a signal is over with its time"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let sleeps = 0
    program.onPark = () => {
      sleeps = sleepsFor(h.task)
      throw new Asleep("it waits")
    }
    const time = BigInt(LONG_SLEEP_MS) * BigInt(NS_PER_SECOND / 1000)
    f.equal("a long wait", program.takeSignal(bitOf(Signal.INT), time), undefined)
    f.isTrue(`it sleeps for ${sleeps} ms`, isAbout(sleeps, LONG_SLEEP_MS))
    f.equal("a wait for no time", program.takeSignal(bitOf(Signal.INT), 0n), -Errno.AGAIN)
    let waits = 0
    program.onPark = () => void waits++
    const begin = sharedNow()
    const short = BigInt(SHORT_SLEEP_MS) * BigInt(NS_PER_SECOND / 1000)
    f.equal("a short wait", program.takeSignal(bitOf(Signal.INT), short), -Errno.AGAIN)
    f.isTrue("it was over too soon", sharedNow() - begin > SHORT_SLEEP_MS - 0.01)
    f.isTrue("it did not wait", waits > 0)
    f.equal("a wait for less than no time", program.takeSignal(0n, -1n), -Errno.INVAL)
    f.isWhole(h)
    isInRust(f, h, TAKE)
  },
  "a program that was told to end doesn't hear that it can't start a thread"(f) {
    const h = new Hand(false)
    const { calls } = h.world
    calls.spawnThread = (p, argument) => h.world.programs.spawnThread(p.slot, 0, argument)
    const program = new Program(h, 1, threadsMemory())
    f.isTrue("a thread starts", (program.startThread(1) ?? 0) > 0)
    h.world.signals.kill(h.task.pid, Signal.TERM)
    let heard: unknown
    try {
      heard = program.startThread(2)
    } catch (error) {
      heard = error
    }
    f.isTrue("the program goes on", heard === LEAVE)
    f.equal("its status", h.world.kernel.exitOf(h.task.slot), signaled(Signal.TERM))
  },
  // The C library ends each handler with such a change. If the next handler began within it, many signals would nest.
  "a quiet change of the mask runs no handler, and the next call does"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    const handled = handles(h, program, RAN)
    const signal = bitOf(Signal.INT)
    const change = (what: string, how: number, runs: number): void => {
      f.equal(what, program.mask(how, signal), 0)
      f.equal(`handlers that ran after ${what}`, handled(), runs)
    }
    change("a mask that holds it back", MaskChange.Block, 0)
    send(h)
    change("the same mask once more", MaskChange.Block, 0)
    change("a quiet mask that lets it in", MaskChange.Unblock | NO_DISPATCH, 0)
    writes(f, program, 1, OLD)
    f.equal("handlers that ran after the write", handled(), 1)
    f.isWhole(h)
  },
  // Whoever adds a call adds nothing here.
  async "every call that Rust has asks for handlers when it is over"(f) {
    const h = new Hand(false)
    handles(h, new Program(h), RAN)
    const offered = await besideAlone(h)
    // Whoever is asked for a wait runs them before it, see `handlesEarly`.
    const isEnd = (said: readonly string[]): boolean =>
      WAITS.has(said.at(-1) ?? "") ||
      (said.at(-1) === HANDLERS && said.indexOf(HANDLERS) === said.length - 1)
    for (const [name, call] of Object.entries(offered)) {
      f.equal(`${name}, when none is due`, call(BUDGETS[0]).includes(HANDLERS), false)
      send(h)
      if (name === CLAIMS) {
        f.equal("a claim with a handler due", call(BUDGETS[0]).join(), "handles")
        continue
      }
      for (const budget of BUDGETS) {
        const said = call(budget)
        f.isTrue(`${name} with a budget of ${budget}: ${said.join()}`, isEnd(said))
      }
      h.world.signals.claimSignal(h.task.slot)
    }
    f.isTrue("there are no calls", Object.keys(offered).length > 0)
    send(h)
    const mask = offered[MASK]!
    f.equal(
      "a mask for which none may run",
      mask(BUDGETS[0], NO_DISPATCH).includes(HANDLERS),
      false,
    )
    f.isWhole(h)
  },
  // Nothing to add here either.
  async "every call looks at the clock when its turn is over, and goes on"(f) {
    const offered = await besideAlone(new Hand(false))
    for (const [name, call] of Object.entries(offered)) {
      if (OF_HANDLERS.has(name)) continue
      // Also when it finds at once that there is nothing to do.
      for (const first of [0, UNKNOWN, OUTSIDE]) {
        const [inTurn, after] = BUDGETS.map((budget) => call(budget, first).join())
        f.equal(`${name} with ${first}`, after, inTurn ? `${CLOCK},${inTurn}` : CLOCK)
      }
    }
    for (const name of OF_HANDLERS) {
      const said = Array.from({ length: 2 * A_TURN }, () => offered[name]!(BUDGETS[0]).join())
      f.equal(
        `what two turns of ${name} say`,
        said.filter((what) => what !== "").join(),
        "pause,pause",
      )
    }
  },
  "a program that calls for more than one turn stays in Rust"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const { budget } = program
    let looks = 0
    h.world.calls.tick = () => {
      looks++
      budget.value = A_TURN
      return 0
    }
    budget.value = 0
    program.pipe()
    for (let calls = 0; calls < 3 * A_TURN; calls += 2) {
      writes(f, program, 1, OLD)
      reads(f, program, 0, OLD)
    }
    f.equal("looks at the clock", looks, 4)
    // The bytes that a call moves count too, so this one is over its turn in the middle.
    const fd = h.open(FILES.old, { flags: Open.CREAT, write: true })
    f.equal("a file", h.world.by.truncate(h.task, fd, 2 * PIPE_BYTES), 0)
    budget.value = 2
    program.list([BUFFER, PIPE_BYTES], [BUFFER, PIPE_BYTES])
    f.equal("a long read", program.read(fd), 0)
    f.equal("its count", program.moved, 2 * PIPE_BYTES)
    f.equal("looks at the clock after it", looks, 5)
    f.isWhole(h)
    isInRust(f, h, "fd_write")
    isInRust(f, h, "fd_read")
  },
  "a thread waits for a word until another one wakes it"(f) {
    const h = new Hand(false)
    const { first, second } = twoThreads(h)
    // The first time it goes on for nothing, and waits on.
    const waits = onWaits(first, { unheard: () => {} }, () => {
      setWord(second, OUTER, 1)
      f.equal("threads woken elsewhere", second.wakeAt(INNER, ALL), 0)
      f.equal("threads woken", second.wakeAt(OUTER, 1), 1)
      f.equal("threads woken once more", second.wakeAt(OUTER, 1), 0)
    })
    f.equal("the wait", first.waitAt(OUTER), WaitResult.Woken)
    f.equal("waits", waits(), 2)
    f.equal("a wait after that", first.waitAt(OUTER), WaitResult.Changed)
    nobodyWaits(f, h)
    f.isWhole(h)
    isInRust(f, h, WAIT)
    isInRust(f, h, "wake")
  },
  "a thread waits for a word until its time is over"(f) {
    const h = new Hand(false)
    const { first } = twoThreads(h)
    let waits = 0
    first.onPark = () => void waits++
    f.equal("no time at all", first.waitAt(OUTER, 0, 0n), WaitResult.Late)
    f.equal("waits for that", waits, 0)
    const begin = performance.now()
    const time = BigInt(SHORT_SLEEP_MS * 1e6)
    f.equal("a short time", first.waitAt(OUTER, 0, time), WaitResult.Late)
    f.isTrue("it was over too soon", performance.now() - begin >= SHORT_SLEEP_MS)
    f.isTrue("it did not wait", waits > 0)
    nobodyWaits(f, h)
    f.isWhole(h)
    isInRust(f, h, WAIT)
  },
  "a thread waits for all 64 bits of a word"(f) {
    const h = new Hand(false)
    const { first, second } = twoThreads(h)
    const value = (1n << 40n) | 7n
    first.view.setBigInt64(OUTER, value, true)
    f.equal("another upper half", first.waitAtLong(OUTER, 7n), WaitResult.Changed)
    f.equal("another lower half", first.waitAtLong(OUTER, 1n << 40n), WaitResult.Changed)
    onFirstWait(first, () => f.equal("threads woken", second.wakeAt(OUTER, ALL), 1))
    f.equal("the wait", first.waitAtLong(OUTER, value), WaitResult.Woken)
    f.isWhole(h)
    isInRust(f, h, "__waffle_wait64")
  },
  "a thread cannot wait where no word is"(f) {
    const TRAP = -1
    const h = new Hand(false)
    const { first } = twoThreads(h)
    const { length } = first.bytes
    f.equal("in the middle of a word", first.waitAt(OUTER + 2), TRAP)
    f.equal("in the middle of a long one", first.waitAtLong(OUTER + 4, 0n), TRAP)
    f.equal("behind the memory", first.waitAt(length), TRAP)
    f.equal("the last word", first.waitAt(length - 4, 1), WaitResult.Changed)
    f.isWhole(h)
  },
  "a thread is woken where its handler waits, and nowhere else": (f) => waitsInHandler(f, false),
  "a handler sleeps until its own wake, also when the thread was woken before": (f) =>
    waitsInHandler(f, true),
  "a changed word in a handler needs no second sleep"(f) {
    const h = new Hand(false)
    const { first } = twoThreads(h)
    let inner: number | undefined
    const handled = handles(h, first, RAN, () => void (inner = first.waitAt(INNER, 1)))
    const sleeps = onFirstWait(first, () => send(h))
    f.equal("the outer wait", first.waitAt(OUTER), WaitResult.Woken)
    f.equal("the inner wait", inner, WaitResult.Changed)
    f.equal("handlers", handled(), 1)
    f.equal("sleeps", sleeps(), 1)
    nobodyWaits(f, h)
    f.isWhole(h)
    isInRust(f, h, WAIT)
  },
  "a wake while the thread leaves its wait for a handler survives a signal taken elsewhere"(f) {
    const h = new Hand(false)
    const { first, second } = twoThreads(h)
    const { kernel } = h.world
    const host = kernel.core ?? kernel
    const leave = host.endWaitAt
    const looks = losesSignal(f, h, first)
    let transfer = 0
    const sleeps = onFirstWait(first, () => {
      send(h)
      host.endWaitAt = (slot) => {
        host.endWaitAt = leave
        f.equal("thread leaving its wait", slot, h.task.slot)
        transfer = second.wakeAt(OUTER, ALL) ?? 0
        return leave.call(host, slot)
      }
    })
    try {
      f.equal("the outer wait", first.waitAt(OUTER), WaitResult.Woken)
    } finally {
      host.endWaitAt = leave
    }
    f.equal("looks for the handler", looks(), 1)
    f.equal("woken during the transfer", transfer, 1)
    f.equal("sleeps", sleeps(), 1)
    nobodyWaits(f, h)
    f.isWhole(h)
    isInRust(f, h, WAIT)
  },
  "a wait ends for a signal that the C library has put off"(f) {
    const h = new Hand(false)
    const { first } = twoThreads(h)
    const handled = handles(h, first, RAN)
    onFirstWait(first, () => {
      h.world.signals.critical(h.task.slot, true)
      send(h)
    })
    f.equal("the wait", first.waitAt(OUTER), WaitResult.Woken)
    f.equal("handlers that ran", handled(), 0)
    nobodyWaits(f, h)
    f.isWhole(h)
    isInRust(f, h, WAIT)
  },
  "a thread keeps a wake that came before a signal whose handler doesn't run"(f) {
    const h = new Hand(false)
    const { first, second } = twoThreads(h)
    const looks = losesSignal(f, h, first)
    onFirstWait(first, () => {
      f.equal("threads woken", second.wakeAt(OUTER, ALL), 1)
      send(h)
    })
    // Nobody wakes it a second time.
    f.equal("the wait", first.waitAt(OUTER), WaitResult.Woken)
    f.equal("looks for the handler", looks(), 1)
    nobodyWaits(f, h)
    f.isWhole(h)
    isInRust(f, h, WAIT)
  },
  "a handler jumps out of a wait, and the next one is for another word"(f) {
    const h = new Hand(false)
    const { first, second } = twoThreads(h)
    jumpsOut(f, h, first, () => void first.waitAt(OUTER))
    onFirstWait(first, () => {
      f.equal("threads that wait for the old word", second.wakeAt(OUTER, ALL), 0)
      f.equal("threads that wait for the new one", second.wakeAt(INNER, ALL), 1)
    })
    f.equal("the wait", first.waitAt(INNER), WaitResult.Woken)
    nobodyWaits(f, h)
    f.isWhole(h)
  },
  "a sleep is over with its time"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let waits = 0
    program.onPark = () => void waits++
    f.equal("no time at all", program.sleep(Clock.MONOTONIC, 0, true), 0)
    f.equal("a time long ago", program.sleep(Clock.REALTIME, 1000.5, false), 0)
    f.equal("waits for that", waits, 0)
    for (const isLong of [true, false])
      for (const clock of [Clock.REALTIME, Clock.MONOTONIC]) {
        const now = clock === Clock.REALTIME ? wallNow : sharedNow
        const begin = now()
        waits = 0
        const time = isLong ? SHORT_SLEEP_MS : begin + SHORT_SLEEP_MS
        const what = `${isLong ? "so long" : "until"} on clock ${clock}`
        f.equal(what, program.sleep(clock, time, isLong), 0)
        // Its nanoseconds are cut to whole ones.
        f.isTrue(`${what}: it was over too soon`, now() - begin > SHORT_SLEEP_MS - 0.01)
        f.isTrue(`${what}: it was over too late`, now() - begin < LONG_SLEEP_MS)
        f.isTrue(`${what}: it did not wait`, waits > 0)
        f.equal(`${what}: what it had left`, program.left, undefined)
      }
    isInRust(f, h, "clock_nanosleep")
    f.equal("a clock that is none", program.sleep(7 as Clock, 0, true), -Errno.INVAL)
    f.isWhole(h)
  },
  "a sleep until a time asks the clock that it names"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let length = 0
    handles(h, program, RAN_AND_RESTARTS)
    // Somebody has set the computer's clock back by an hour since the page began.
    setShared(performance.timeOrigin + AN_HOUR_MS)
    try {
      for (const [clock, now] of [
        [Clock.REALTIME, wallNow],
        [Clock.MONOTONIC, sharedNow],
      ] as const) {
        length = 0
        // Nobody sleeps here: the wait says how long it would be, and a signal ends it.
        onFirstWait(program, () => {
          length = sleepsFor(h.task)
          send(h)
        })
        const answer = program.sleep(clock, now() + LONG_SLEEP_MS, false)
        f.equal(`until on clock ${clock}`, answer, -Errno.INTR)
        const isRight = Math.abs(length - LONG_SLEEP_MS) < 10_000
        f.isTrue(`on clock ${clock} it would sleep ${length} ms`, isRight)
      }
    } finally {
      setShared(performance.timeOrigin)
    }
    f.isWhole(h)
    isInRust(f, h, "clock_nanosleep")
  },
  "a sleep for a time that is none, or with an unknown flag"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const times: readonly (readonly [seconds: number, nanoseconds: number])[] = [
      [0, NS_PER_SECOND],
      [0, -1],
      [-1, 0],
      [-1, NS_PER_SECOND - 1],
    ]
    for (const flags of [0, TIMER_ABSTIME])
      for (const [seconds, rest] of times)
        f.equal(
          `${seconds} s and ${rest} ns`,
          program.sleepFor(Clock.MONOTONIC, seconds, rest, flags),
          -Errno.INVAL,
        )
    const last = program.sleepFor(Clock.MONOTONIC, 0, NS_PER_SECOND - 1, TIMER_ABSTIME)
    f.equal("the last one of a second, long ago", last, 0)
    for (const flags of [2, TIMER_ABSTIME | 2, -1])
      f.equal(
        `the unknown flags ${flags}`,
        program.sleepFor(Clock.MONOTONIC, 0, 0, flags),
        -Errno.INVAL,
      )
    f.isWhole(h)
    isInRust(f, h, "clock_nanosleep")
  },
  "a handler ends a sleep, and the program gets the rest"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let onHandler: number | undefined
    // `SA_RESTART` does nothing for a sleep.
    const handled = handles(h, program, RAN_AND_RESTARTS, () => void (onHandler = program.left))
    onFirstWait(program, () => send(h))
    f.equal("sleep", program.sleep(Clock.MONOTONIC, LONG_SLEEP_MS, true), -Errno.INTR)
    f.equal("handlers that ran", handled(), 1)
    const left = program.left ?? -1
    f.isTrue(`it has ${left} ms left`, left > LONG_SLEEP_MS - 10_000 && left <= LONG_SLEEP_MS)
    f.equal("the rest that the handler finds", onHandler, undefined)
    onFirstWait(program, () => send(h))
    const until = wallNow() + LONG_SLEEP_MS
    f.equal("until a time", program.sleep(Clock.REALTIME, until, false), -Errno.INTR)
    f.equal("the rest of that", program.left, undefined)
    f.isWhole(h)
    isInRust(f, h, "clock_nanosleep")
  },
  "somebody else wakes a sleep too early"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let waits = 0
    program.onPark = () => {
      if (++waits > 3) throw new Asleep("it waits again")
      h.world.wakes.wakeProcess(h.task.slot)
    }
    f.equal("sleep", program.sleep(Clock.MONOTONIC, LONG_SLEEP_MS, true), undefined)
    f.equal("waits", waits, 4)
    f.isWhole(h)
  },
  "a read waits until a timer is due"(f) {
    const h = new Hand(false)
    const [program, timing] = [new Program(h), new Timing(h)]
    const timer = timing.create()
    let waits = 0
    program.onPark = () => void waits++
    // On a busy machine a short timer may be due before the read begins.
    for (let ms = SHORT_SLEEP_MS; waits === 0; ms *= 2) {
      const begin = performance.now()
      timing.set(timer, ms)
      f.equal("read", readsTimer(program, timer), 0)
      f.isTrue("it was over too soon", performance.now() - begin > ms - 0.01)
      f.equal("its count", program.moved, TIMER_BYTES)
      f.equal("how often it was due", ticksOf(program), 1)
    }
    const waitsAgain = onFirstWait(program, () => {
      f.equal("a timer that is off: until when it waits", h.task.deadline, Infinity)
      timing.set(timer, -1)
    })
    f.equal("read once it is set again", readsTimer(program, timer), 0)
    f.equal("waits until it is set again", waitsAgain(), 1)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "somebody sets a timer while a read waits for it"(f) {
    const h = new Hand(false)
    const [program, timing] = [new Program(h), new Timing(h)]
    const timer = timing.create()
    timing.set(timer, LONG_SLEEP_MS)
    const sleeps: number[] = []
    const sets = [LONG_SLEEP_MS / 2, undefined, -1].map((ms) => () => {
      sleeps.push(sleepsFor(h.task))
      timing.set(timer, ms)
    })
    onWaits(program, ...sets)
    f.equal("read", readsTimer(program, timer), 0)
    f.equal("how often it was due", ticksOf(program), 1)
    const [first = 0, second = 0, third = 0] = sleeps
    f.equal("waits", sleeps.length, 3)
    f.isTrue(`first it sleeps for ${first} ms`, isAbout(first, LONG_SLEEP_MS))
    f.isTrue(`then for ${second} ms`, isAbout(second, LONG_SLEEP_MS / 2))
    f.equal("then for ever", third, Infinity)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "a read takes what another one waits for, and tells it that the timer was due"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [program, waiter, timing] = [new Program(h), new Program(h), new Timing(h)]
    const other = (waiter.by = secondThread(h))
    const timer = timing.create()
    const begin = performance.now()
    timing.set(timer, SHORT_SLEEP_MS)
    const deadlines: number[] = []
    waiter.onPark = () => {
      deadlines.push(other.deadline)
      if (deadlines.length > 1) throw new Asleep("it waits again")
      while (performance.now() - begin <= SHORT_SLEEP_MS);
      const wakes = kernel.proc(other.slot, P.Wake)
      f.equal("the read that comes by", readsTimer(program, timer), 0)
      f.equal("how often it was due", ticksOf(program), 1)
      f.isTrue("nobody woke the other one", kernel.proc(other.slot, P.Wake) !== wakes)
    }
    f.equal("the read that waited", readsTimer(waiter, timer), undefined)
    f.equal("waits", deadlines.length, 2)
    f.equal("until when it waits now that the timer is off", deadlines[1], Infinity)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "a timer with a period counts what nobody has read"(f) {
    const h = new Hand(false)
    const [program, timing] = [new Program(h), new Timing(h)]
    const timer = timing.create()
    // Three periods and a half after it was due first.
    timing.set(timer, -3.5 * LONG_SLEEP_MS, LONG_SLEEP_MS)
    f.equal("read", readsTimer(program, timer, LITTLE), 0)
    f.equal("its count", program.moved, TIMER_BYTES)
    f.equal("how often it was due", ticksOf(program), 4)
    let sleeps = 0
    const waits = onFirstWait(program, () => {
      sleeps = sleepsFor(h.task)
      timing.set(timer, -1)
    })
    f.equal("the next read", readsTimer(program, timer), 0)
    f.equal("waits", waits(), 1)
    f.isTrue(`it sleeps for ${sleeps} ms`, isAbout(sleeps, LONG_SLEEP_MS / 2))
    f.equal("too little room", readsTimer(program, timer, TIMER_BYTES - 1), Errno.INVAL)
    const other = timing.create(true)
    f.equal("a timer that nobody waits for", readsTimer(program, other), Errno.AGAIN)
    timing.set(other, -1)
    f.equal("and once it is due", readsTimer(program, other), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "an epoll watches one of many timers"(f) {
    const h = new Hand(false)
    const [program, timing, watching] = [new Program(h), new Timing(h), new Watching(h)]
    const timers = Array.from({ length: 8 }, () => timing.create())
    for (const timer of timers) timing.set(timer, LONG_SLEEP_MS)
    const [first = 0, ...others] = timers
    const epoll = watching.create()
    watching.control(epoll, Ctl.ADD, first, Ready.In)
    timing.set(first, -1)
    f.equal("news of it", textOf(watching.told(epoll)), `${Ready.In} of ${first}`)
    for (const timer of others) {
      let sleeps = 0
      program.onPark = () => {
        sleeps = sleepsFor(h.task)
        throw new Asleep("it waits")
      }
      f.equal(`read of timer ${timer}`, readsTimer(program, timer), undefined)
      f.isTrue(`timer ${timer} is due in ${sleeps} ms`, isAbout(sleeps, LONG_SLEEP_MS))
    }
    f.isWhole(h)
  },
  "a handler runs while a read waits for a timer"(f) {
    const h = new Hand(false)
    const [program, timing] = [new Program(h), new Timing(h)]
    const timer = timing.create()
    timing.set(timer, LONG_SLEEP_MS)
    let handled = handles(h, program, RAN_AND_RESTARTS, () => timing.set(timer, -1))
    onFirstWait(program, () => send(h))
    f.equal("read with SA_RESTART", readsTimer(program, timer), 0)
    f.equal("handlers that ran", handled(), 1)
    timing.set(timer, LONG_SLEEP_MS)
    handled = handles(h, program, RAN)
    onFirstWait(program, () => send(h))
    f.equal("read without it", readsTimer(program, timer), Errno.INTR)
    f.equal("handlers that ran then", handled(), 1)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "an open of a FIFO waits for the other end, whichever comes first"(f) {
    for (const [mine, others] of [
      [Rights.READ, Rights.WRITE],
      [Rights.WRITE, Rights.READ],
    ] as const) {
      const h = new Hand(false)
      makeFifo(h.world)
      const [program, other] = [new Program(h), new Program(h)]
      other.by = childOf(h, h.task, WORKER)
      const waits = onFirstWait(program, () => {
        isUntold(f, "the descriptor that nobody may hear of yet", program)
        f.equal("the other open", other.open(FIFO, others), 0)
      })
      f.equal("open", program.open(FIFO, mine), 0)
      f.equal("its descriptor", program.opened, 0)
      f.equal("waits", waits(), 1)
      const [reader, writer] = mine === Rights.READ ? [program, other] : [other, program]
      writes(f, writer, 0, NEW)
      reads(f, reader, 0, NEW)
      f.equal("close", program.close(0), 0)
      f.equal("the other close", other.close(0), 0)
      isInRust(f, h, "path_open_mode")
      isInRust(f, h, "fd_close")
      isInRust(f, h, "fd_read")
      f.isWhole(h)
    }
  },
  "an open of a FIFO for nothing but its name waits for nobody, and is no end of it"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const [program, other] = [new Program(h), new Program(h)]
    other.by = childOf(h, h.task, WORKER)
    program.list([BUFFER, 1])
    for (const rights of [Rights.READ, Rights.WRITE]) {
      f.equal("open", program.open(FIFO, rights, 0, Open.PATH), 0)
      f.equal("its descriptor", program.opened, 0)
      f.equal("read", program.read(0), Errno.BADF)
      const written = other.open(FIFO, Rights.WRITE, FdFlag.NONBLOCK)
      f.equal("nobody reads", written, ENXIO)
      f.equal("close", program.close(0), 0)
    }
    isInRust(f, h, "path_open_mode")
    f.isWhole(h)
  },
  "a child of posix_spawn gets its end of a FIFO when somebody opens the other, and its parent waits"(
    f,
  ) {
    for (const [oflags, others] of [
      [LibcOpen.READ, Rights.WRITE],
      [LibcOpen.WRITE, Rights.READ],
    ] as const) {
      const h = new Hand(false)
      makeFifo(h.world)
      const [child, other] = [new Program(h), new Program(h)]
      const by = childOf(h, h.task)
      child.by = by
      other.by = childOf(h, h.task, WORKER)
      const { calls, kernel } = h.world
      const unfinished = new Unfinished(h.task.slot)
      const action = { kind: FileActionKind.OPEN, fd: 3, path: FIFO, oflags, mode: 0 } as const
      const opens = (): number => applyAction(calls, by, action, unfinished)
      const wakes = (): number => kernel.proc(h.task.slot, P.Wake)
      for (const time of ["first", "second"]) {
        f.equal(`the ${time} try`, opens(), BLOCK)
        f.equal("the wake word that the parent has to see", kernel.parkedAt, wakes())
        f.equal("a descriptor of the child", kernel.fdHigh(by.slot) > 3, false)
      }
      f.equal("the other end", other.open(FIFO, others), 0)
      f.isTrue("nobody has woken the parent", kernel.parkedAt !== wakes())
      f.equal("its descriptor", opens(), 3)
      f.equal("a file that the child still keeps", kernel.proc(by.slot, P.Uses), 0)
      const [reader, writer] = others === Rights.WRITE ? [child, other] : [other, child]
      writes(f, writer, writer === child ? 3 : 0, NEW)
      reads(f, reader, reader === child ? 3 : 0, NEW)
      f.isWhole(h)
    }
  },
  "somebody comes and goes while an open of a FIFO waits"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const [program, other] = [new Program(h), new Program(h)]
    other.by = childOf(h, h.task, WORKER)
    onFirstWait(program, () => {
      f.equal("the other open", other.open(FIFO, Rights.WRITE), 0)
      writes(f, other, 0, NEW)
      f.equal("the other close", other.close(0), 0)
    })
    f.equal("open", program.open(FIFO, Rights.READ), 0)
    reads(f, program, 0, NEW)
    f.equal("read at the end", program.read(0), 0)
    f.equal("its count", program.moved, 0)
    // It has met somebody, and the next one has not.
    const waits = onFirstWait(program, () => {})
    f.equal("the next open", program.open(FIFO, Rights.WRITE), 0)
    f.equal("waits while somebody reads", waits(), 0)
    onWaits(program)
    for (const fd of [0, 1]) f.equal(`close ${fd}`, program.close(fd), 0)
    f.equal("an open once all have gone", program.open(FIFO, Rights.READ), undefined)
    f.isWhole(h)
  },
  "an open of a FIFO that does not wait"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const program = new Program(h)
    const open = (rights: Rights): number | undefined => program.open(FIFO, rights, FdFlag.NONBLOCK)
    f.equal("to write when nobody reads", open(Rights.WRITE), ENXIO)
    f.equal("a descriptor after that", program.opened, undefined)
    f.equal("to do nothing", open(0 as Rights), Errno.INVAL)
    f.equal("to read", open(Rights.READ), 0)
    program.list([BUFFER, LITTLE])
    f.equal("read before anybody writes", program.read(0), 0)
    f.equal("its count", program.moved, 0)
    f.equal("to write", open(Rights.WRITE), 0)
    f.equal("read when nothing is there", program.read(0), Errno.AGAIN)
    writes(f, program, 1, NEW)
    reads(f, program, 0, NEW)
    f.equal("close", program.close(0), 0)
    h.world.by.setSignal(h.task, Signal.PIPE, SignalMode.IGNORE)
    f.equal("write when nobody reads any more", program.write(1), EPIPE)
    f.equal("to write once more", open(Rights.WRITE), ENXIO)
    f.equal("to read once more", open(Rights.READ), 0)
    f.isWhole(h)
    isInRust(f, h, "path_open_mode")
  },
  "a handler runs while an open of a FIFO waits"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const [program, other] = [new Program(h), new Program(h)]
    other.by = childOf(h, h.task, WORKER)
    let handled = handles(h, program, RAN_AND_RESTARTS, () => {
      f.equal("the other open", other.open(FIFO, Rights.BOTH), 0)
    })
    onFirstWait(program, () => send(h))
    f.equal("open with SA_RESTART", program.open(FIFO, Rights.READ), 0)
    f.equal("its descriptor", program.opened, 0)
    f.equal("handlers that ran", handled(), 1)
    f.equal("close", program.close(0), 0)
    f.equal("the other close", other.close(0), 0)
    handled = handles(h, program, RAN)
    onFirstWait(program, () => send(h))
    f.equal("open without it", program.open(FIFO, Rights.READ), Errno.INTR)
    isUntold(f, "its descriptor then", program)
    f.equal("handlers that ran then", handled(), 1)
    f.equal("the descriptor that it had", program.close(0), Errno.BADF)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
    isInRust(f, h, "path_open_mode")
  },
  "a FIFO without a name goes when a handler ends its open"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const program = new Program(h)
    secondThread(h)
    handles(h, program, RAN)
    onFirstWait(program, () => {
      h.unlink(FIFO)
      send(h)
    })
    f.equal("open", program.open(FIFO, Rights.READ), Errno.INTR)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("the descriptor that it had", program.close(0), Errno.BADF)
    makeFifo(h.world)
    f.equal("another one", program.open(FIFO, Rights.BOTH), 0)
    h.unlink(FIFO)
    writes(f, program, 0, NEW)
    reads(f, program, 0, NEW)
    f.equal("close of the last, which has no name", program.close(0), 0)
    f.isWhole(h)
  },
  "a FIFO that a handler finds isn't open"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const [program, other] = [new Program(h), new Program(h)]
    other.by = childOf(h, h.task, WORKER)
    let act = (): void => {
      // The handler has paths of its own.
      const memory = program.bytes.slice()
      f.equal("a file that the thread keeps in the handler", kept(h), 0)
      const written = other.open(FIFO, Rights.WRITE, FdFlag.NONBLOCK)
      f.equal("to write while the handler runs", written, ENXIO)
      f.equal("another file", program.open(LOCKED, Rights.READ), 0)
      f.equal("the other end", other.open(FIFO, Rights.BOTH), 0)
      program.bytes.set(memory)
    }
    const handled = handles(h, program, RAN_AND_RESTARTS, () => act())
    onFirstWait(program, () => send(h))
    f.equal("open", program.open(FIFO, Rights.READ), 0)
    f.equal("its descriptor, after that of the handler", program.opened, 1)
    for (const each of [program, other]) f.equal("close", each.close(each === program ? 1 : 0), 0)
    act = () => h.unlink(FIFO)
    onFirstWait(program, () => send(h))
    f.equal("open, and it has no name after that", program.open(FIFO, Rights.READ), Errno.NOENT)
    f.equal("handlers that ran", handled(), 2)
    f.isWhole(h)
    isInRust(f, h, "path_open_mode")
  },
  "other threads don't see a FIFO that is being opened"(f) {
    const h = new Hand(false)
    const { kernel, by } = h.world
    makeFifo(h.world)
    const [program, second, other] = [new Program(h), new Program(h), new Program(h)]
    other.by = childOf(h, h.task, WORKER)
    second.by = secondThread(h)
    let child = -1
    onFirstWait(program, () => {
      f.equal("a descriptor to close", by.close(second.by!, 0), -Errno.BADF)
      f.equal("another file", second.open(LOCKED, Rights.READ), 0)
      f.equal("gets the first descriptor", second.opened, 0)
      child = forkChild(kernel, second.by!.slot)
      f.equal("the other end", other.open(FIFO, Rights.WRITE), 0)
    })
    f.equal("open", program.open(FIFO, Rights.READ), 0)
    f.equal("its descriptor", program.opened, 1)
    f.isTrue("the child has the other file", kernel.file(child, 0) >= 0)
    f.equal("and not the FIFO", kernel.file(child, 1), NONE)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("close", program.close(1), 0)
    const written = other.open(FIFO, Rights.WRITE, FdFlag.NONBLOCK)
    f.equal("to write when its only reader is gone", written, ENXIO)
    f.isWhole(h)
    isInRust(f, h, "path_open_mode")
  },
  "another thread takes the last descriptor while an open of a FIFO waits"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const [program, second, other] = [new Program(h), new Program(h), new Program(h)]
    other.by = childOf(h, h.task, WORKER)
    second.by = secondThread(h)
    setProcessWord(h.world.kernel, h.task.slot, P.FileLimit, 1)
    onFirstWait(program, () => {
      f.equal("another file", second.open(LOCKED, Rights.READ), 0)
      f.equal("the other end", other.open(FIFO, Rights.WRITE), 0)
    })
    f.equal("open", program.open(FIFO, Rights.READ), Errno.MFILE)
    f.equal("a file that the thread still keeps", kept(h), 0)
    const written = other.open(FIFO, Rights.WRITE, FdFlag.NONBLOCK)
    f.equal("nobody reads", written, ENXIO)
    f.isWhole(h)
  },
  "another thread starts a program while an open of a FIFO waits"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    makeFifo(h.world)
    const [second, other] = [new Program(h), new Program(h)]
    other.by = childOf(h, h.task, WORKER)
    second.by = secondThread(h)
    onFirstWait(second, () =>
      h.world.programs.replace(h.task.slot, NEXT_PROGRAM, NEXT_RUNS, WORKER),
    )
    let left: unknown
    try {
      second.open(FIFO, Rights.READ)
    } catch (error) {
      left = error
    }
    f.isTrue("the thread that waits leaves", left === LEAVE)
    for (const { slot } of [second.by, h.task]) endProcess(kernel, slot, kernel.exitOf(slot))
    f.equal("the process goes on", kernel.proc(h.task.slot, P.Job), Job.Exec)
    f.equal("a descriptor of the new program", kernel.file(h.task.slot, 0), NONE)
    const written = other.open(FIFO, Rights.WRITE, FdFlag.NONBLOCK)
    f.equal("nobody reads", written, ENXIO)
    f.isWhole(h)
  },
  "a FIFO closes with exec when that was asked"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    makeFifo(h.world)
    const program = new Program(h)
    for (const [fd, flags] of [0, Open.CLOEXEC].entries()) {
      f.equal("open", program.open(FIFO, Rights.BOTH, 0, flags), 0)
      const word = kernel.proc(h.task.slot, P.Fds + fd)
      f.equal(`whether ${fd} does`, (word & FD_CLOEXEC) !== 0, flags !== 0)
    }
    f.isWhole(h)
    isInRust(f, h, "path_open_mode")
  },
  "a handler jumps out of a read that waits, and an open of a FIFO follows"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const program = new Program(h)
    program.pipe()
    secondThread(h)
    program.list([BUFFER, LITTLE])
    jumpsOut(f, h, program, () => void program.read(0))
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("open", program.open(FIFO, Rights.BOTH), 0)
    f.equal("its descriptor", program.opened, 2)
    f.equal("close", program.close(2), 0)
    f.isWhole(h)
  },
  "there are only so many FIFOs"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const [names, last] = [
      Array.from({ length: MAX_FIFOS }, (_, i) => `/open/fifo-${i}`),
      "/open/last",
    ]
    for (const name of names.concat(last)) makeFifo(h.world, name)
    for (const name of names) f.equal(`open ${name}`, program.open(name, Rights.BOTH), 0)
    f.equal("one more", program.open(last, Rights.BOTH), Errno.NFILE)
    f.equal("one that is open", program.open(names[0]!, Rights.READ), 0)
    f.equal("close", program.close(3), 0)
    f.equal("the last one now", program.open(last, Rights.BOTH), 0)
    f.equal("its descriptor", program.opened, 3)
    f.isWhole(h)
    isInRust(f, h, "path_open_mode")
  },
  "a flock waits until the other one goes"(f) {
    const h = new Hand(false)
    const [program, other] = lockers(h, 2) as [Program, Program]
    f.equal("shared", program.flock(0, Flock.SHARED), 0)
    f.equal("also shared", other.flock(0, Flock.SHARED | Flock.NONBLOCK), 0)
    f.equal("alone", other.flock(0, Flock.EXCLUSIVE | Flock.NONBLOCK), LockErrno.AGAIN)
    // That has cost the other one what it had.
    f.equal("the first one alone", program.flock(0, Flock.EXCLUSIVE | Flock.NONBLOCK), 0)
    const waits = onFirstWait(other, () => {
      f.equal("unlock", program.flock(0, Flock.UNLOCK), 0)
    })
    f.equal("alone after a wait", other.flock(0, Flock.EXCLUSIVE), 0)
    f.equal("waits", waits(), 1)
    f.equal("shared then", program.flock(0, Flock.SHARED | Flock.NONBLOCK), LockErrno.AGAIN)
    onFirstWait(program, () => f.equal("close", other.close(0), 0))
    f.equal("shared after the close", program.flock(0, Flock.SHARED), 0)
    f.equal(
      "an operation that isn't one",
      program.flock(0, Flock.SHARED | Flock.EXCLUSIVE),
      Errno.INVAL,
    )
    f.equal("a descriptor that isn't open", program.flock(7, Flock.SHARED), Errno.BADF)
    f.equal("ranges beside it", other.open(LOCKED, Rights.BOTH), 0)
    f.equal("which don't know it", other.lock(0, Command.SET, WRITE), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_flock")
    isInRust(f, h, "fd_close")
  },
  "locks on bytes are cut and joined"(f) {
    const h = new Hand(false)
    const [program, other] = lockers(h, 2) as [Program, Program]
    const { pid } = h.task
    const set = (mode: LockMode, start: number, length: number): void =>
      f.equal(
        `lock ${mode} ${start} ${length}`,
        program.lock(0, Command.SET, mode, start, length),
        0,
      )
    f.equal("nothing there", inTheWay(other), NO_LOCK)
    set(WRITE, 0, 100)
    f.equal("one's own is not in the way", inTheWay(program), NO_LOCK)
    f.equal("all of it", inTheWay(other), `${WRITE} ${pid} 0 100`)
    set(NONE_THERE, 30, 40)
    f.equal("the first half", inTheWay(other), `${WRITE} ${pid} 0 30`)
    f.equal("the hole", inTheWay(other, 30, 40), NO_LOCK)
    f.equal("the second half", inTheWay(other, 30, 41), `${WRITE} ${pid} 70 30`)
    set(READ, 20, 60)
    f.equal("another mode over both", inTheWay(other, 25, 1), `${READ} ${pid} 20 60`)
    f.equal("what is left at the start", inTheWay(other, 0, 1), `${WRITE} ${pid} 0 20`)
    f.equal("what is left at the end", inTheWay(other, 99, 1), `${WRITE} ${pid} 80 20`)
    set(READ, 0, 20)
    f.equal("joined with what it touches", inTheWay(other, 0, 1), `${READ} ${pid} 0 80`)
    set(WRITE, 0, 0)
    f.equal("to the end of everything", inTheWay(other, 5000), `${WRITE} ${pid} 0 0`)
    set(NONE_THERE, 0, 0)
    f.equal("none is left", inTheWay(other), NO_LOCK)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "where a lock on bytes begins, and what is refused"(f) {
    const h = new Hand(false)
    const [program, other] = lockers(h, 2) as [Program, Program]
    const { pid } = h.task
    const [FILE_BYTES, AT] = [4096, 50]
    const locks = (
      whence: Whence,
      start: number | bigint,
      length: number | bigint,
    ): number | undefined => program.lock(0, Command.SET, WRITE, start, length, whence)
    program.seekTo(0, AT)
    f.equal("from the position", locks(Whence.CUR, 10, 5), 0)
    f.equal("that is", inTheWay(other), `${WRITE} ${pid} 60 5`)
    program.lock(0, Command.SET, NONE_THERE)
    f.equal("from the end back", locks(Whence.END, 0, -6), 0)
    f.equal("that is then", inTheWay(other), `${WRITE} ${pid} ${FILE_BYTES - 6} 6`)
    program.lock(0, Command.SET, NONE_THERE)
    f.equal("the last byte that there can be", locks(Whence.SET, NO_END, 1), 0)
    f.equal("one after that", locks(Whence.SET, BigInt(NO_END) + 1n, 1), EOVERFLOW)
    f.equal("a length that leads there", locks(Whence.CUR, 0, BigInt(NO_END)), EOVERFLOW)
    f.equal("the largest numbers", locks(Whence.END, 2n ** 63n - 1n, 2n ** 63n - 1n), EOVERFLOW)
    f.equal("before the start", locks(Whence.CUR, -AT - 1, 1), Errno.INVAL)
    f.equal("back before the start", locks(Whence.CUR, 0, -AT - 1), Errno.INVAL)
    f.equal("the smallest numbers", locks(Whence.SET, -(2n ** 63n), -(2n ** 63n)), Errno.INVAL)
    f.equal("another place", program.lock(0, Command.SET, WRITE, 0, 0, 3), Errno.INVAL)
    f.equal("another mode", program.lock(0, Command.SET, 3), Errno.INVAL)
    f.equal("asking for no lock", program.lock(0, Command.GET, NONE_THERE), Errno.INVAL)
    for (const command of [-1, 6, 9])
      f.equal(`command ${command}`, program.lock(0, command, WRITE), Errno.INVAL)
    f.equal("a descriptor that isn't open", program.lock(9, 6, WRITE), Errno.BADF)
    f.equal("open to read", program.open(LOCKED, Rights.READ), 0)
    f.equal("a lock to write there", program.lock(1, Command.SET, WRITE), Errno.BADF)
    f.equal("asking there", program.lock(1, Command.GET, WRITE), 0)
    f.equal("a lock to read there", program.lock(1, Command.SET, READ), 0)
    f.equal(
      "no room for the answer",
      program.lock(0, Command.GET, WRITE, 0, 0, 0, 0x7fffffff),
      EFAULT,
    )
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "locks of an open file and of a process know each other"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    for (const time of ["once", "twice"]) f.equal(time, program.open(LOCKED, Rights.BOTH), 0)
    f.equal("of the open file", program.lock(0, Command.SET_FILE, WRITE, 0, 10), 0)
    f.equal("of another one", program.lock(1, Command.SET_FILE, WRITE, 5, 10), LockErrno.AGAIN)
    f.equal("of the process", program.lock(1, Command.SET, READ, 5, 10), LockErrno.AGAIN)
    f.equal("who has it", program.lock(1, Command.GET_FILE, READ), 0)
    f.equal("nobody that can be named", program.found, `${WRITE} -1 0 10`)
    f.equal("of the process beside it", program.lock(1, Command.SET, WRITE, 10, 10), 0)
    f.equal("its close", program.close(1), 0)
    f.equal("a file that has lost none", program.lock(0, Command.GET_FILE, WRITE), 0)
    f.equal("and nothing of the process", program.found, NO_LOCK)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "two processes that would wait for each other"(f) {
    const h = new Hand(false)
    const [one, two, three] = lockers(h, 3) as [Program, Program, Program]
    ;[one, two, three].forEach((program, at) => {
      f.equal(`its own byte ${at}`, program.lock(0, Command.SET, WRITE, at, 1), 0)
    })
    const waitFor = (program: Program, at: number): number | undefined =>
      program.lock(0, Command.SET_WAIT, WRITE, at, 1)
    let last: number | undefined
    onFirstWait(one, () => {
      onFirstWait(two, () => {
        last = waitFor(three, 0)
        f.equal("unlock", three.lock(0, Command.SET, NONE_THERE), 0)
      })
      f.equal("the second gets on", waitFor(two, 2), 0)
      f.equal("and unlocks", two.lock(0, Command.SET, NONE_THERE), 0)
    })
    f.equal("the first gets on", waitFor(one, 1), 0)
    f.equal("the third would close the circle", last, LockErrno.DEADLK)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "a circle with one in it that was woken already"(f) {
    const h = new Hand(false)
    const [one, two] = lockers(h, 2) as [Program, Program]
    f.equal("a byte of the first", one.lock(0, Command.SET, WRITE, 0, 1), 0)
    f.equal("one of the other", two.lock(0, Command.SET, WRITE, 1, 1), 0)
    onFirstWait(one, () => {
      f.equal("unlock", two.lock(0, Command.SET, NONE_THERE, 1, 1), 0)
      // The first will get on, though it has not looked yet. So the other one waits, and there is no answer.
      const answer = two.lock(0, Command.SET_WAIT, WRITE, 0, 1)
      f.equal("the other one waits", answer, undefined)
    })
    f.equal("the first gets on", one.lock(0, Command.SET_WAIT, WRITE, 1, 1), 0)
    f.equal("and unlocks", one.lock(0, Command.SET, NONE_THERE), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  // On Linux its call is over by then, or begins anew afterwards.
  "a program waits for no lock while its handler runs"(f) {
    const h = new Hand(false)
    const [one, two] = lockers(h, 2) as [Program, Program]
    f.equal("a byte of the first", one.lock(0, Command.SET, WRITE, 0, 1), 0)
    f.equal("one of the other", two.lock(0, Command.SET, WRITE, 1, 1), 0)
    // The signal comes between the call and its sleep. A call that is woken by one looks again first, and leaves no note then.
    const handled = handlesEarly(h, one, false, () => {
      const answer = two.lock(0, Command.SET_WAIT, WRITE, 0, 1)
      f.equal("the other one waits, and closes no circle", answer, undefined)
      f.equal("unlock", two.lock(0, Command.SET, NONE_THERE), 0)
    })
    f.equal("the first gets on", one.lock(0, Command.SET_WAIT, WRITE, 1, 1), 0)
    f.equal("handlers that ran", handled(), 1)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "a call that waits for a lock puts that aside for a handler"(f) {
    const h = new Hand(false)
    const [one, two] = lockers(h, 2) as [Program, Program]
    f.equal("a byte of the first", one.lock(0, Command.SET, WRITE, 0, 1), 0)
    f.equal("one of the other", two.lock(0, Command.SET, WRITE, 1, 1), 0)
    let last: number | undefined = 0
    // What is done before a handler runs whose signal comes after the call has looked, and before it sleeps.
    onFirstWait(one, () => {
      // TypeScript's own note of a lock does the same. Only the last one is asked, which is for the calls in Rust.
      const restore = one.place.seat.notes.at(-1)!.putAside()
      last = two.lock(0, Command.SET_WAIT, WRITE, 0, 1)
      restore()
      f.equal("unlock", two.lock(0, Command.SET, NONE_THERE), 0)
    })
    f.equal("the first gets on", one.lock(0, Command.SET_WAIT, WRITE, 1, 1), 0)
    f.equal("the other one waits, and closes no circle", last, undefined)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "a circle of processes in which a second thread waits"(f) {
    const h = new Hand(false)
    const [one, two] = lockers(h, 2) as [Program, Program]
    f.equal("a byte of the first", one.lock(0, Command.SET, WRITE, 0, 1), 0)
    f.equal("one of the other", two.lock(0, Command.SET, WRITE, 1, 1), 0)
    const second = new Program(h)
    second.by = secondThread(h)
    let last: number | undefined
    onFirstWait(second, () => {
      last = two.lock(0, Command.SET_WAIT, WRITE, 0, 1)
      f.equal("unlock", two.lock(0, Command.SET, NONE_THERE), 0)
    })
    f.equal("the second thread gets on", second.lock(0, Command.SET_WAIT, WRITE, 1, 1), 0)
    f.equal("the other process would close the circle", last, LockErrno.DEADLK)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "a circle with the lock of an open file in it"(f) {
    const h = new Hand(false)
    const [one, two, three] = lockers(h, 3) as [Program, Program, Program]
    f.equal("a byte of a process", one.lock(0, Command.SET, WRITE, 0, 1), 0)
    f.equal("one of an open file", two.lock(0, Command.SET_FILE, WRITE, 1, 1), 0)
    f.equal("one of another process", three.lock(0, Command.SET, WRITE, 2, 1), 0)
    f.equal("the file waits", two.lock(0, Command.SET_WAIT_FILE, WRITE, 2, 1), undefined)
    f.equal("the other process waits", three.lock(0, Command.SET_WAIT, WRITE, 0, 1), undefined)
    const last = one.lock(0, Command.SET_WAIT, WRITE, 1, 1)
    f.equal("the first one would close the circle", last, LockErrno.DEADLK)
    // As on Linux, only a process is told so.
    f.equal("unlock", two.lock(0, Command.SET_FILE, NONE_THERE), 0)
    f.equal("the file has its byte again", two.lock(0, Command.SET_FILE, WRITE, 1, 1), 0)
    f.equal("so the first one waits", one.lock(0, Command.SET_WAIT, WRITE, 1, 1), undefined)
    const closes = two.lock(0, Command.SET_WAIT_FILE, WRITE, 2, 1)
    f.equal("the file closes the circle", closes, undefined)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "a thread leaves while its lock on bytes waits, and its process goes on"(f) {
    // Of its two threads the first one leaves, or the second one.
    for (const isFirst of [true, false]) {
      for (const isWatched of [false, true]) {
        const h = new Hand(false)
        const [program, other] = lockers(h, 2) as [Program, Program]
        const second = secondThread(h)
        f.equal("a byte of the first", program.lock(0, Command.SET, WRITE, 0, 1), 0)
        f.equal("one of the other", other.lock(0, Command.SET, WRITE, 1, 1), 0)
        const { slot } = (program.by = isFirst ? h.task : second)
        f.equal("a wait", program.lock(0, Command.SET_WAIT, WRITE, 1, 1), undefined)
        endsWatched(h.world, isWatched, () => h.world.processes.end(slot, THREAD_OVER))
        // Nobody of the process waits any more, so this is no circle.
        const last = other.lock(0, Command.SET_WAIT, WRITE, 0, 1)
        f.equal(`a wait for its byte, ${isFirst}, watched ${isWatched}`, last, undefined)
        f.isWhole(h)
      }
    }
  },
  "an open file waits for a lock and is closed, and another one gets its row"(f) {
    for (const isWatched of [false, true]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const [program, waiter, next] = Array.from({ length: 3 }, () => new Program(h)) as [
        Program,
        Program,
        Program,
      ]
      const { slot } = (waiter.by = childOf(h, h.task, WORKER))
      next.by = childOf(h, h.task, WORKER)
      for (const each of [program, waiter]) f.equal("open", each.open(LOCKED, Rights.BOTH), 0)
      const file = kernel.file(slot, 0)
      f.equal("a byte", program.lock(0, Command.SET, WRITE, 0, 1), 0)
      const waits = waiter.lock(0, Command.SET_WAIT_FILE, WRITE, 0, 1)
      f.equal("the file waits for it", waits, undefined)
      endsWatched(h.world, isWatched, () => endProcess(kernel, slot, 0))
      f.equal("open again", next.open(LOCKED, Rights.BOTH), 0)
      f.equal("in the same row", kernel.file(next.by.slot, 0), file)
      f.equal("another byte", next.lock(0, Command.SET_FILE, WRITE, 1, 1), 0)
      const last = program.lock(0, Command.SET_WAIT, WRITE, 1, 1)
      f.equal(`a wait for that, watched ${isWatched}`, last, undefined)
      f.isWhole(h)
    }
  },
  "another process waits for one whose handler runs during its own wait"(f) {
    const h = new Hand(false)
    const [program, other] = lockers(h, 2) as [Program, Program]
    f.equal("a byte of the first", program.lock(0, Command.SET, WRITE, 0, 1), 0)
    f.equal("one of the other", other.lock(0, Command.SET, WRITE, 1, 1), 0)
    // The handler could give the byte up, so this is no circle.
    const waits = (): void =>
      f.equal("a wait for its byte", other.lock(0, Command.SET_WAIT, WRITE, 0, 1), undefined)
    const handled = handles(h, program, RAN, waits)
    onFirstWait(program, () => send(h))
    const answer = program.lock(0, Command.SET_WAIT, WRITE, 1, 1)
    f.equal("the handler ends its wait", answer, Errno.INTR)
    f.equal("handlers that ran", handled(), 1)
    f.isWhole(h)
  },
  "a handler jumps out of a wait for a lock"(f) {
    const h = new Hand(false)
    const [program, other] = lockers(h, 2) as [Program, Program]
    f.equal("a byte of the first", program.lock(0, Command.SET, WRITE, 0, 1), 0)
    f.equal("one of the other", other.lock(0, Command.SET, WRITE, 1, 1), 0)
    jumpsOut(f, h, program, () => void program.lock(0, Command.SET_WAIT, WRITE, 1, 1))
    f.equal("it does something else", program.seekTo(0, 5), 0)
    const last = other.lock(0, Command.SET_WAIT, WRITE, 0, 1)
    f.equal("a wait for its byte", last, undefined)
    f.isWhole(h)
  },
  "a range counted from the position or the end stays while its lock waits"(f) {
    const h = new Hand(false)
    const [program, other] = lockers(h, 2) as [Program, Program]
    const second = new Program(h)
    second.by = secondThread(h)
    const { pid } = h.task
    const [FILE_BYTES, AT] = [4096, 50]
    program.seekTo(0, AT)
    for (const [whence, start, size] of [
      [Whence.CUR, AT, FILE_BYTES],
      [Whence.END, FILE_BYTES + LITTLE, FILE_BYTES + LITTLE],
    ] as const) {
      f.equal("the other has all", other.lock(0, Command.SET, WRITE), 0)
      onFirstWait(program, () => {
        second.seekTo(0, size)
        writes(f, second, 0, NEW)
        f.equal("unlock", other.lock(0, Command.SET, NONE_THERE), 0)
      })
      f.equal("a wait", program.lock(0, Command.SET_WAIT, WRITE, 0, 10, whence), 0)
      f.equal("which bytes", inTheWay(other), `${WRITE} ${pid} ${start} 10`)
      f.equal("give them up", program.lock(0, Command.SET, NONE_THERE), 0)
    }
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "another thread closes the descriptor while a lock on bytes waits"(f) {
    const ways = {
      close: (h: Hand, helper: Task) => h.world.by.close(helper, 0),
      "another file there": (h: Hand, helper: Task) => h.world.by.dup(helper, 1, 0, true, false),
    } as const
    for (const [way, closes] of Object.entries(ways)) {
      const h = new Hand(false)
      const [program, other] = lockers(h, 2) as [Program, Program]
      f.equal("open", program.open(FILES.other, Rights.BOTH, 0, Open.CREAT), 0)
      const helper = secondThread(h)
      f.equal("a lock on other bytes", program.lock(0, Command.SET, WRITE, 20, 1), 0)
      f.equal("bytes of the other", other.lock(0, Command.SET, WRITE, 0, 10), 0)
      onFirstWait(program, () => {
        f.equal(way, closes(h, helper), 0)
        f.equal("unlock", other.lock(0, Command.SET, NONE_THERE), 0)
      })
      const answer = program.lock(0, Command.SET_WAIT, WRITE, 0, 1)
      f.equal(`${way}: the wait`, answer, Errno.BADF)
      f.equal(`${way}: nothing is left`, h.world.words[G.Locks], 0)
      f.equal(`${way}: a file that the thread still keeps`, kept(h), 0)
      f.isWhole(h)
    }
  },
  "another thread puts another file at the descriptor while a lock of the open file waits"(f) {
    const locks = {
      fd_flock: {
        takes: (program: Program, fd: number) =>
          program.flock(fd, Flock.EXCLUSIVE | Flock.NONBLOCK),
        waits: (program: Program) => program.flock(0, Flock.EXCLUSIVE),
        gives: (program: Program) => program.flock(0, Flock.UNLOCK),
      },
      fd_lock: {
        takes: (program: Program, fd: number) => program.lock(fd, Command.SET_FILE, WRITE, 0, 1),
        waits: (program: Program) => program.lock(0, Command.SET_WAIT_FILE, WRITE, 0, 1),
        gives: (program: Program) => program.lock(0, Command.SET_FILE, NONE_THERE),
      },
    } as const
    for (const [what, { takes, waits, gives }] of Object.entries(locks)) {
      const h = new Hand(false)
      const [program, other] = lockers(h, 2) as [Program, Program]
      for (const each of [program, other])
        f.equal("open", each.open(FILES.other, Rights.BOTH, 0, Open.CREAT), 0)
      f.equal("the first file stays open", program.dup(0, 2), 2)
      const helper = secondThread(h)
      f.equal(`${what}: the other has it`, takes(other, 0), 0)
      onFirstWait(program, () => {
        f.equal(`${what}: dup`, h.world.by.dup(helper, 1, 0, true, false), 0)
        f.equal(`${what}: unlock`, gives(other), 0)
      })
      f.equal(`${what}: the wait`, waits(program), 0)
      f.equal(`${what}: the first file is locked`, takes(other, 0), LockErrno.AGAIN)
      f.equal(`${what}: the other file is not`, takes(other, 1), 0)
      f.equal(`${what}: a file that the thread still keeps`, kept(h), 0)
      f.isWhole(h)
      isInRust(f, h, what)
    }
  },
  "flock looks at the operation before the descriptor"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    f.equal("a wrong operation", program.flock(0, Flock.SHARED | Flock.EXCLUSIVE), Errno.INVAL)
    f.equal("a right one", program.flock(0, Flock.SHARED), Errno.BADF)
    f.equal("a wrong command", program.lock(0, 9, WRITE), Errno.BADF)
    f.isWhole(h)
    isInRust(f, h, "fd_flock")
  },
  "a descriptor that is only a name can't be locked"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    f.equal("open", program.open(LOCKED, Rights.BOTH, 0, Open.PATH), 0)
    f.equal("flock", program.flock(0, Flock.SHARED), Errno.BADF)
    f.equal("a lock on bytes", program.lock(0, Command.SET, READ), Errno.BADF)
    f.equal("no lock on bytes", program.lock(0, Command.SET, NONE_THERE), Errno.BADF)
    f.equal("asking", program.lock(0, Command.GET, READ), Errno.BADF)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "pipes, FIFOs and whatever else is open can be locked"(f) {
    const h = new Hand(false)
    makeFifo(h.world)
    const [program, other] = [new Program(h), new Program(h)]
    const [alone, shared] = [Flock.EXCLUSIVE | Flock.NONBLOCK, Flock.SHARED | Flock.NONBLOCK]
    f.equal("a pipe", program.pipe(), 0)
    f.equal("a FIFO", program.open(FIFO, Rights.BOTH), 0)
    other.by = childOf(h, h.task, WORKER)
    f.equal("the FIFO again", other.open(FIFO, Rights.BOTH), 0)
    f.equal("lock the FIFO", program.flock(2, alone), 0)
    f.equal("it is the same FIFO", other.flock(3, shared), LockErrno.AGAIN)
    f.equal("lock one end of the pipe", program.flock(0, alone), 0)
    f.equal("the other end is the same pipe", other.flock(1, shared), LockErrno.AGAIN)
    f.equal("another pipe", other.pipe(), 0)
    f.equal("it has locks of its own", other.flock(4, alone), 0)
    for (const fd of [4, 5]) f.equal(`close ${fd}`, other.close(fd), 0)

    f.equal("bytes, where one can't write", program.lock(0, Command.SET, WRITE), Errno.BADF)
    f.equal("bytes", program.lock(1, Command.SET, WRITE), 0)
    f.equal("of the other process", other.lock(0, Command.SET, READ), LockErrno.AGAIN)
    const back = other.lock(0, Command.SET, READ, 0, -1, Whence.END)
    f.equal("a pipe ends where it begins", back, Errno.INVAL)
    onFirstWait(other, () => f.equal("close one end", program.close(1), 0))
    f.equal("a wait for the bytes", other.lock(0, Command.SET_WAIT, READ), 0)

    f.equal("the other process's copy", other.close(0), 0)
    onFirstWait(other, () => f.equal("the last of that end", program.close(0), 0))
    f.equal("a wait for the pipe", other.flock(1, Flock.EXCLUSIVE), 0)
    f.equal("close the pipe", other.close(1), 0)
    isInRust(f, h, "fd_flock")
    isInRust(f, h, "fd_lock")

    // TypeScript closes this one, and gives up the lock.
    const epoll = new Watching(h).create()
    f.equal("lock an epoll", program.flock(epoll, alone), 0)
    f.equal("close it", program.close(epoll), 0)
    f.equal("only the FIFO's lock is left", h.world.words[G.Locks], 1)
    f.equal("its bytes too", program.lock(2, Command.SET, WRITE), 0)
    f.equal("the other process has them open", other.lock(3, Command.SET, READ), LockErrno.AGAIN)
    h.world.five.close(2)
    f.equal("a child still has the open file, so only that lock is left", h.world.words[G.Locks], 1)
    f.isWhole(h)
  },
  "a handler runs while a call waits for bytes"(f) {
    const h = new Hand(false)
    const [program, other] = lockers(h, 2) as [Program, Program]
    f.equal("a byte of the first", program.lock(0, Command.SET, WRITE, 0, 1), 0)
    f.equal("one of the other", other.lock(0, Command.SET, WRITE, 1, 1), 0)
    let handled = handles(h, program, RAN_AND_RESTARTS, () => {
      // The first one waits for nobody while its handler runs.
      f.equal("the other waits for it", other.lock(0, Command.SET_WAIT, WRITE, 0, 1), undefined)
      f.equal("and gives up its byte", other.lock(0, Command.SET, NONE_THERE), 0)
    })
    onFirstWait(program, () => send(h))
    f.equal("with SA_RESTART", program.lock(0, Command.SET_WAIT, WRITE, 1, 1), 0)
    f.equal("handlers that ran", handled(), 1)
    f.equal("the first gives it up", program.lock(0, Command.SET, NONE_THERE, 1, 1), 0)
    f.equal("so the other gets it", other.lock(0, Command.SET, WRITE, 1, 1), 0)
    handled = handles(h, program, RAN)
    onFirstWait(program, () => send(h))
    f.equal("without it", program.lock(0, Command.SET_WAIT, WRITE, 1, 1), Errno.INTR)
    f.equal("handlers that ran then", handled(), 1)
    f.equal("nobody waits any more", other.lock(0, Command.SET_WAIT, WRITE, 0, 1), undefined)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "whoever has a lock ends"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [program, other, third] = lockers(h, 3) as [Program, Program, Program]
    f.equal("bytes of the other", other.lock(0, Command.SET, WRITE, 0, 10), 0)
    f.equal("its open file", other.lock(0, Command.SET_FILE, WRITE, 20, 10), 0)
    onFirstWait(program, () => endProcess(kernel, other.by!.slot, 0))
    f.equal("a wait for both", program.lock(0, Command.SET_WAIT, WRITE), 0)
    // One that waits, and ends there, doesn't count for anybody.
    f.equal("a wait that goes on", third.lock(0, Command.SET_WAIT, WRITE), undefined)
    endProcess(kernel, third.by!.slot, 0)
    f.equal("unlock", program.lock(0, Command.SET, NONE_THERE), 0)
    f.equal("nothing is left", h.world.words[G.Locks], 0)
    f.isWhole(h)
  },
  "a lock goes with the last descriptor of its open file"(f) {
    const h = new Hand(false)
    const [program, other] = lockers(h, 2) as [Program, Program]
    f.equal("a copy", program.dup(0, 5), 5)
    f.equal("lock", program.flock(0, Flock.EXCLUSIVE), 0)
    f.equal("close one", program.close(0), 0)
    f.equal("it is still there", other.flock(0, Flock.SHARED | Flock.NONBLOCK), LockErrno.AGAIN)
    f.equal("another file", program.open("/open/b", Rights.READ), 0)
    onFirstWait(other, () =>
      f.equal("the other file in the place of the last", program.dup(0, 5, DupFlag.EXACT), 5),
    )
    f.equal("a wait", other.flock(0, Flock.SHARED), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_dup")
    isInRust(f, h, "fd_close")
  },
  "a lock goes though a Worker that was told to stop still has the file": (f) =>
    outlivesTheLost(f, () => {}),
  "a lock goes though a Worker that was told to stop still has to close the file": (f) =>
    outlivesTheLost(f, ({ words }, { slot }) => {
      // As `put_descriptor` leaves it after its first step.
      const row = PROC_BASE + slot * P.WORDS
      words[row + P.Closing] = words[row + P.Fds]! & FD_FILE
      words[row + P.Fds] = 0
    }),
  "a lock goes though a call of a Worker that was told to stop still has the file": (f) =>
    outlivesTheLost(f, ({ words }, { slot }) => {
      // Another thread has closed the descriptor during the call.
      const row = PROC_BASE + slot * P.WORDS
      words[row + P.Uses] = words[row + P.Fds]! & FD_FILE
      words[row + P.Fds] = 0
    }),
  "a lock stays while a thread of its process runs, though the Worker of the first one is lost"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [program, other] = lockers(h, 2) as [Program, Program]
    f.equal("lock", program.flock(0, Flock.EXCLUSIVE), 0)
    const { slot } = secondThread(h)
    const child = new Program(h)
    child.by = childOf(h, h.task, WORKER)
    setProcessWord(kernel, h.task.slot, P.Worker, OTHER)
    kernel.condemn(OTHER)
    f.equal("a child closes its copy", child.close(0), 0)
    const tries = (): number | undefined => other.flock(0, Flock.EXCLUSIVE | Flock.NONBLOCK)
    f.equal("the lock is there", tries(), LockErrno.AGAIN)
    endProcess(kernel, slot, kernel.exitOf(slot))
    f.equal("and goes with the last thread", tries(), 0)
    f.isWhole(h)
  },
  "a lock goes with the last one who runs, though two of a lost Worker have its file twice"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    f.equal("open", program.open(LOCKED, Rights.BOTH), 0)
    f.equal("a copy", program.dup(0, 5), 5)
    f.equal("lock", program.flock(0, Flock.EXCLUSIVE), 0)
    for (const worker of [OTHER, OTHER]) childOf(h, h.task, worker)
    const other = new Program(h)
    other.by = childOf(h, h.task, WORKER)
    f.equal("a file of its own", other.open(LOCKED, Rights.BOTH), 0)
    for (const fd of [0, 5]) f.equal("close what it shares", other.close(fd), 0)
    f.equal("close one", program.close(0), 0)
    h.world.kernel.condemn(OTHER)
    const tries = (): number | undefined => other.flock(1, Flock.EXCLUSIVE | Flock.NONBLOCK)
    f.equal("the lock is there", tries(), LockErrno.AGAIN)
    f.equal("close the last one", program.close(5), 0)
    f.equal("and it goes", tries(), 0)
    f.isWhole(h)
  },
  "the locks of a program go when its Worker is told to stop, and its file later"(f) {
    const h = new Hand(false)
    const { kernel, words } = h.world
    const [lost, other] = [new Program(h), new Program(h)]
    const { slot } = (lost.by = childOf(h, h.task, OTHER))
    other.by = childOf(h, h.task, WORKER)
    for (const program of [lost, other]) f.equal("open", program.open(LOCKED, Rights.BOTH), 0)
    const file = kernel.file(slot, 0)
    f.equal("lock the file", lost.flock(0, Flock.EXCLUSIVE), 0)
    f.equal("lock some bytes", lost.lock(0, Command.SET, WRITE, 0, 10), 0)
    f.equal("in the way", other.flock(0, Flock.EXCLUSIVE | Flock.NONBLOCK), LockErrno.AGAIN)
    onFirstWait(other, () => void kernel.condemn(OTHER))
    f.equal("a wait", other.flock(0, Flock.EXCLUSIVE), 0)
    f.equal("the bytes", other.lock(0, Command.SET, WRITE, 0, 10), 0)
    f.equal("only its own are left", words[G.Locks], 2)
    f.equal("the file is still open", kernel.fileWord(file, F.Refs), 1)
    f.isWhole(h)
    isInRust(f, h, "fd_flock")
    isInRust(f, h, "fd_lock")
  },
  "there are only so many locks"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    f.equal("open", program.open(LOCKED, Rights.BOTH), 0)
    const set = (mode: LockMode, start: number, length: number): number | undefined =>
      program.lock(0, Command.SET, mode, start, length)
    let count = 0
    while (set(WRITE, count * 10, 5) === 0) count++
    // There is always room to cut one in two.
    f.equal("so many", count, MAX_LOCKS - 1)
    f.equal("one more", set(WRITE, count * 10, 5), LockErrno.NOLCK)
    f.equal("a hole in one", set(NONE_THERE, 2, 1), 0)
    f.equal("another hole", set(NONE_THERE, 12, 1), LockErrno.NOLCK)
    f.equal("the end of one", set(NONE_THERE, 14, 1), 0)
    f.equal("all of them", set(NONE_THERE, 0, 0), 0)
    f.equal("nothing is left", h.world.words[G.Locks], 0)
    f.isWhole(h)
    isInRust(f, h, "fd_lock")
  },
  "an epoll hears of what a pipe's calls do"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [program, watching] = [new Program(h), new Watching(h)]
    program.pipe()
    const [reads_, writes_] = [watching.create(), watching.create()]
    watching.control(reads_, Ctl.ADD, 0, Ready.In)
    watching.control(writes_, Ctl.ADD, 1, Ready.Out)
    const [forBytes, forRoom] = [childOf(h, h.task, WORKER), childOf(h, h.task, WORKER)]
    const woken = new Set<number>()
    kernel.onWake = (slot) => void woken.add(slot)
    // Those that are woken together take turns, so their order says nothing here.
    const namesOf = (slots: readonly number[]): string => slots.toSorted((a, b) => a - b).join()
    const wokenBy = (what: string, act: () => number | undefined, ...wanted: Task[]): void => {
      woken.clear()
      f.equal(what, act(), 0)
      f.equal(`woken by ${what}`, namesOf(Array.from(woken)), namesOf(wanted.map((t) => t.slot)))
    }
    const sleeps = (task: Task, epoll: number): void => {
      const { proc } = h.world.seat
      h.world.seat.proc = task
      watching.sleepOn(epoll)
      h.world.seat.proc = proc
    }
    sleeps(forBytes, reads_)
    program.list([BUFFER, PIPE_BYTES])
    wokenBy("a write", () => program.write(1), forBytes)
    wokenBy("a write that finds no room", () => program.write(1) ?? 0)
    f.equal("news for the reader", textOf(watching.told(reads_)), `${Ready.In} of 0`)
    f.equal("news for the writer", textOf(watching.told(writes_)), "")
    sleeps(forRoom, writes_)
    // The first process still waits for room too, since its write found none.
    wokenBy("a read", () => program.read(0), h.task, forRoom)
    f.equal("news for the reader of an empty pipe", textOf(watching.told(reads_)), "")
    f.equal(
      "news for the writer of an empty pipe",
      textOf(watching.told(writes_)),
      `${Ready.Out} of 1`,
    )
    // The children have the writing end too.
    for (const child of [forBytes, forRoom]) h.world.by.close(child, 1)
    sleeps(forBytes, reads_)
    wokenBy("the end of the writer", () => h.world.five.close(1), forBytes)
    f.equal("news of the end", textOf(watching.told(reads_)), `${Ready.Hup} of 0`)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
}

stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, (name) => chosen === Core.TYPESCRIPT && ONLY_IN_RUST.has(name))
