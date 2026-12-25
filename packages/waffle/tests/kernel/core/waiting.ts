/**
 * How a call waits: what ends its wait, what becomes of its open file, and the signal handlers that are due when it is over.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/waiting.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import {
  Access,
  ChildCode,
  Clock,
  FdFlag,
  Open,
  Signal,
  SignalMode,
} from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import type { Waits } from "../../../kernel/core/waits.ts"
import { FROM_THREAD, LIBC_CANCEL } from "../../../kernel/core-ts/combined/calls.ts"
import { NO_DISPATCH } from "../../../kernel/core-ts/combined/core/five.ts"
import { MaskChange, Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { FIRST_VOLUME, LoadState } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Volumes } from "../../../kernel/core-ts/late/volumes.ts"
import { Ctl } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import {
  Disposition,
  Errno,
  Head,
  P,
  Signal as KernelSignal,
  Task,
  W,
  WaitResult,
  WORKER_BASE,
} from "../core.ts"
import { setShared, sharedNow, wallNow } from "../../../store/clock.ts"
import { AT_CWD, stopClock, WORKER } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { bridgesAlone, coreFile } from "./files.ts"
import { type Case, ColdFile, type Findings, runCases } from "./findings.ts"
import { kill, setpgid, signal, threadKill } from "./programs.ts"
import { childOf, NEXT, START, thread } from "./relatives.ts"
import { Asleep, BUFFER, OUT, Program, threadsMemory } from "./program.ts"
import { chooseCore } from "./version.ts"
import { Timing } from "./timers.ts"
import { type Told, Watching } from "./watching.ts"

const PIPE_BYTES = 65536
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
/**
 * In TypeScript a call that never waits comes back first, and the handler runs at the end of the next one that can. A handler
 * ends a call that waits for the disk. It takes any time for a sleep, and saves a file for `O_SYNC` that is only in memory. And a
 * thread whose wait an exception ended waits at the old place for ever. That core is a copy that goes when the last call is in
 * Rust, so it stays as it is.
 */
const ONLY_IN_RUST: ReadonlySet<string> = new Set([
  "programs that read one pipe are woken in turns, so that each gets something",
  "a handler without SA_RESTART runs while a call waits for the disk, and the call goes on",
  "a sleep for a time that is none",
  "a handler is due, and runs before a call comes back",
  "every call that Rust has asks for handlers when it is over",
  "an exception ends a wait, and the next one is for another word",
  "every call looks at the clock when its turn is over, and goes on",
  "a program that calls for more than one turn stays in Rust",
  "a program that was told to end doesn't hear that it can't start a thread",
  "a stop that comes between two calls holds before the next one comes back",
  "a write with O_SYNC of nothing, or to a file in memory, does not wait",
])
/** With calls left before the next look at the clock, and with none. */
const BUDGETS = [1000, 0] as const

const WAIT = "__waffle_wait32"
const TAKE = "sigtimedwait"
const CLAIM = "claim_signal"
/** As the tables have the status of a program that has ended by itself. */
const EXITED_WITH_3 = 3 << 8

const kept = ({ task, world }: Hand): number => world.kernel.proc(task.slot, P.Uses)
/** A second thread of the first process. */
function secondThread(h: Hand): Task {
  const { kernel } = h.world
  const slot = thread(h, h.task, true)
  h.task.threaded = true
  return new Task(slot, h.task.pid, h.task.slot, kernel.proc(slot, P.Thread))
}
/** The handler of `SIGINT` runs `act`. Answers how often it ran. */
function handles(h: Hand, program: Program, answer: number, act = (): void => {}): () => number {
  const { kernel } = h.world
  kernel.dispose(h.task.slot, Signal.INT, Disposition.Handle, false)
  let handled = 0
  program.place.seat.dispatch = () => {
    if (kernel.claimSignal(h.task.slot) !== Signal.INT) return 0
    handled++
    act()
    return answer
  }
  return () => handled
}
/** The first wait runs `act`, and the program is not there to wait for more. */
function onFirstWait(program: Program, act: () => void): () => number {
  let waits = 0
  program.onPark = () => {
    if (++waits > 1) throw new Asleep("it waits again")
    act()
  }
  return () => waits
}
/** A signal in a mask of the program. */
const bitOf = (signal: number): bigint => 1n << BigInt(signal - 1)
const send = ({ task, world: { kernel } }: Hand): void => void kernel.kill(task.pid, Signal.INT)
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
    f.equal("the other pipe for the descriptor", h.world.calls.dup(h.task, 2, 0, true, false), 0)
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
/** That the program's last call needed nothing of the TypeScript core. */
function isInRust(f: Findings, { world: { kernel } }: Hand, name: string): void {
  if (!(kernel.core instanceof CheckedCore)) return
  const { taken, missed } = kernel.core.tally.calls[name]!
  f.equal(`${name}, calls in TypeScript`, missed, 0)
  f.isTrue(`${name} was never made`, taken > 0)
}
const SAVED = "/open/saved"
/** Opens a new file. A write to it is over when the disk has the bytes. */
function opensSaving({ task, world: { calls } }: Hand, flag: number, path = SAVED): number {
  return calls.open(task, AT_CWD, path, true, Open.CREAT, Access.WRITE, flag, 0o644)
}
/** What the disk Worker says to all who have asked so far. */
function answersSaves(f: Findings, { world: { files } }: Hand, errno = 0): void {
  const wanted = Atomics.load(files.w, Head.SYNC_WANT)
  f.isTrue("nobody asked the disk", wanted !== Atomics.load(files.w, Head.SYNC_DONE))
  Atomics.store(files.w, Head.SYNC_ERRNO, errno)
  Atomics.store(files.w, Head.SYNC_DONE, wanted)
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
  const acts = [
    (): void => {
      if (isWokenBefore) f.equal("threads woken before the signal", second.wakeAt(OUTER, ALL), 1)
      send(h)
    },
    (): void => {
      f.equal("threads that still wait outside", second.wakeAt(OUTER, ALL), 0)
      f.equal("threads that wait in the handler", second.wakeAt(INNER, ALL), 1)
    },
  ]
  first.onPark = () => {
    const act = acts.shift()
    if (!act) throw new Asleep("nobody would wake it")
    act()
  }
  f.equal("the wait outside", first.waitAt(OUTER), WaitResult.Woken)
  f.equal("the wait in the handler", inner, WaitResult.Woken)
  f.equal("handlers that ran", handled(), 1)
  f.equal("times that it slept", 2 - acts.length, 2)
  f.equal("threads that wait", waitersOf(h), 0)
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
  core.beside(memory, imports, budget, waits as unknown as Waits).enter(h.task.slot)
  const bare = (whole: string): Bare => {
    const [from, name] = whole.split(".") as [string, string]
    const call = imports[from]![name] as unknown as (...args: readonly unknown[]) => number
    return (most, first = 0) => {
      budget.value = most
      said = []
      // A text becomes a number of whatever type the argument has. Some calls have none.
      const given = Array.from({ length: call.length }, (_, place) =>
        place === 0 ? `${first}` : "0",
      )
      try {
        call(...given)
      } catch (error) {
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
const textOf = (told: Told): string => told.map(([events, fd]) => `${events} of ${fd}`).join()

const FILES = { old: "/open/old", other: "/open/other" } as const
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
    f.equal("the other file", h.world.calls.dup(other, two, one, true, false), one)
    file.answer()
  })
  return { program, one, two, file, waits }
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
      f.equal("the other pipe for the descriptor", h.world.calls.dup(other, 2, 0, true, false), 0)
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
      f.equal("close", h.world.calls.close(other, 0), 0)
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
      f.equal("the other pipe for the descriptor", h.world.calls.dup(other, 2, 0, true, false), 0)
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
  "a handler puts a pipe in the place before a read sleeps": (f) => replacesEarly(f, false, false),
  "a handler naps and does that": (f) => replacesEarly(f, true, false),
  "a handler naps and does that, in a program with threads": (f) => replacesEarly(f, true, true),
  "a handler naps, and closes the pipe before a read sleeps"(f) {
    const h = new Hand(false)
    const reader = new Program(h)
    reader.pipe()
    handlesEarly(h, reader, true, () => f.equal("close", h.world.calls.close(h.task, 0), 0))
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
  "a read gets the bytes that it was woken for, before a handler that reads the same pipe"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    let found: number | undefined
    const handled = handles(h, reader, RAN, () => {
      const outside = reader.bytes.slice()
      h.world.calls.setFlags(h.task, 0, FdFlag.NONBLOCK)
      found = reader.read(0)
      h.world.calls.setFlags(h.task, 0, 0)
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
  "an exception ends a read that waits, and one of another pipe follows"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    writer.by = secondThread(h)
    reader.onPark = () => {
      throw new RangeError("Maximum call stack size exceeded.")
    }
    reader.list([BUFFER, LITTLE])
    let error: unknown
    try {
      reader.read(0)
    } catch (thrown) {
      error = thrown
    }
    f.isTrue("it threw", error instanceof RangeError)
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
      let waits = 0
      program.onPark = () => {
        f.isTrue(`${name}: nobody has asked for page ${cold}`, file.isAsked)
        if (++waits === 1) send(h)
        else file.answer()
      }
      // It begins in the middle of the first page, so a write needs what that one has.
      const count = (cold === 0 ? 1 : PAGES) * PAGE - 2 * LITTLE
      f.equal("seek", program.seekTo(fd, LITTLE), 0)
      program.fill(NEW)
      program.list([BUFFER, LITTLE], [BUFFER, count - LITTLE])
      const what = `${name} that waits for page ${cold}`
      f.equal(what, call(program, fd), 0)
      f.equal(`${what}, its count`, program.moved, count)
      f.equal(`${what}, its waits`, waits, 2)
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
    const ways = {
      fd_sync: (program: Program, fd: number) => program.sync(fd),
      fd_datasync: (program: Program, fd: number) => program.datasync(fd),
      sync: (program: Program) => program.syncAll(),
    } as const
    for (const [name, save] of Object.entries(ways))
      for (const errno of [0, Errno.IO]) {
        const h = new Hand(true)
        const program = new Program(h)
        const { w } = h.world.files
        const fd = h.open("/open/saved", { flags: Open.CREAT, write: true })
        writes(f, program, fd, OLD)
        const handled = handles(h, program, RAN)
        let waits = 0
        program.onPark = () => {
          f.equal(
            `${name}: how often somebody has asked`,
            w[Head.SYNC_WANT]! - w[Head.SYNC_DONE]!,
            1,
          )
          if (++waits === 1) return send(h)
          w[Head.SYNC_DONE] = w[Head.SYNC_WANT]!
          w[Head.SYNC_ERRNO] = errno
          h.world.kernel.wakeDiskWaiters()
        }
        const want = name === "sync" ? 0 - errno : errno
        f.equal(`${name} that ends with ${errno}`, save(program, fd), want)
        f.equal(`${name}, its waits`, waits, 2)
        f.equal(`${name}, handlers that ran`, handled(), 1)
        f.isWhole(h)
        isInRust(f, h, name)
      }
  },
  // Nobody wakes a call for what was over before it could wait.
  "the disk has saved everything before a call can wait for that"(f) {
    const h = new Hand(true)
    const program = new Program(h)
    const { w } = h.world.files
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
    let [waits, errno] = [0, 0]
    program.onPark = () => {
      // The handler runs, and the call waits on.
      if (++waits === 1) return send(h)
      answersSaves(f, h, errno)
    }
    program.list([BUFFER, LITTLE])
    for (errno of [Errno.IO, Errno.NOSPC, 0]) {
      waits = 0
      f.equal(`the disk says ${errno}`, program.write(fd), errno)
      f.equal(`the disk says ${errno}, the count`, program.moved, errno === 0 ? LITTLE : undefined)
      f.equal(`the disk says ${errno}, the waits`, waits, 2)
    }
    f.equal("handlers that ran", handled(), 3)
    // As on Linux, the file has what could not be saved.
    f.equal("its size", h.look(SAVED).size, 3 * LITTLE)
    f.isWhole(h)
    isInRust(f, h, "fd_write")
  },
  "a write with O_SYNC of nothing, or to a file in memory, does not wait"(f) {
    const h = new Hand(true)
    // A write that waits has no answer here.
    const program = new Program(h)
    const [fd, plain] = [opensSaving(h, FdFlag.SYNC), h.open("/open/a", { write: true })]
    program.list([BUFFER, LITTLE])
    f.equal("a file without the flag", program.write(plain), 0)
    program.list([BUFFER, 0])
    f.equal("nothing", program.write(fd), 0)
    f.equal("nothing, the count", program.moved, 0)
    f.isTrue("a volume in memory", new Volumes(h.world.files).mount("/open/d") > FIRST_VOLUME)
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
    look = () => h.world.calls.close(h.task, 5)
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
  "what waits for a process stays with it when TypeScript begins its next program"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const { kernel } = world
    const { core } = kernel
    kernel.changeMask(task.slot, MaskChange.Block, 1 << Signal.INT)
    kill(h, task.pid, Signal.INT)
    const second = thread(h, task, true)
    kernel.replace(second, START, NEXT)
    // As in the page while it has the lock.
    kernel.pageCore = { ready: undefined }
    kernel.core = undefined
    for (const slot of [second, task.slot]) kernel.end(slot, kernel.exitOf(slot))
    kernel.core = core
    f.equal("what waits for the thread", kernel.proc(task.slot, P.Pending), 0)
    f.equal("what waits for the process", kernel.proc(task.slot, P.Shared), 1 << Signal.INT)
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
    kernel.kill(pid, Signal.STOP)
    // Here a Worker rests for as long as its program is stopped.
    calls.spent = () => {
      if (!kernel.isStopped(slot)) return false
      send(h)
      kernel.kill(pid, Signal.CONT)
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
    kernel.kill(pid, STOP_FROM_KEYS)
    let rests = 0
    calls.spent = () => {
      if (!kernel.isStopped(slot)) return false
      rests++
      kernel.kill(pid, Signal.CONT)
      return false
    }
    f.equal("the change of the mask", program.mask(MaskChange.Unblock, bitOf(STOP_FROM_KEYS)), 0)
    f.equal("rests before it came back", rests, 1)
    f.isWhole(h)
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
      kernel.kill(child.pid, Signal.CONT)
      return false
    }
    f.equal("a call", program.pipe(), 0)
    f.equal("rests in it", rests, 0)
    kernel.kill(child.pid, Signal.STOP)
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
    h.world.kernel.kill(h.task.pid, Signal.TERM)
    let end: unknown
    try {
      program.suspend(0n)
    } catch (error) {
      end = error
    }
    f.isTrue("the program goes on", end === LEAVE)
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
    h.world.kernel.end(child.slot, EXITED_WITH_3)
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
    for (const signal of [Signal.INT, Signal.CHLD, KernelSignal.CANCEL])
      kernel.dispose(task.slot, signal, Disposition.Handle, false)
    takes("nothing", nothing)
    const child = childOf(h, task)
    thread(h, task, true)
    kernel.end(child.slot, EXITED_WITH_3)
    kill(h, task.pid, Signal.INT)
    for (const signal of [Signal.INT, LIBC_CANCEL]) threadKill(h, 1, signal)
    const own = [FROM_THREAD, task.pid, 0]
    takes("the thread's own cancel", [LIBC_CANCEL, ...own])
    takes("the thread's own signal", [Signal.INT, ...own])
    f.equal("what it has taken for its process", kernel.proc(task.slot, P.Taken), 0)
    takes("the one of the process", [Signal.INT, 0, 0, 0])
    f.equal("what it has taken for its process then", kernel.proc(task.slot, P.Taken), Signal.INT)
    takes("the end of a child", [Signal.CHLD, ChildCode.EXITED, child.pid, 3])
    takes("nothing any more", nothing)
    f.equal("what it has taken at last", kernel.proc(task.slot, P.Taken), 0)
    f.isWhole(h)
    isInRust(f, h, CLAIM)
    f.equal("a bad address", program.claimSignal(program.bytes.length), -Errno.FAULT)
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
    const { kernel, calls } = h.world
    calls.spawnThread = (p, argument) => kernel.spawnThread(p.slot, 0, argument)
    const program = new Program(h, 1, threadsMemory())
    f.isTrue("a thread starts", (program.startThread(1) ?? 0) > 0)
    kernel.kill(h.task.pid, Signal.TERM)
    let heard: unknown
    try {
      heard = program.startThread(2)
    } catch (error) {
      heard = error
    }
    f.isTrue("the program goes on", heard === LEAVE)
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
        f.equal("a claim with a handler due", call(BUDGETS[0]).join(), "")
        continue
      }
      for (const budget of BUDGETS) {
        const said = call(budget)
        f.isTrue(`${name} with a budget of ${budget}: ${said.join()}`, isEnd(said))
      }
      h.world.kernel.claimSignal(h.task.slot)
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
    f.equal("a file", h.world.calls.truncate(h.task, fd, 2 * PIPE_BYTES), 0)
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
    let waits = 0
    first.onPark = () => {
      // The first time it goes on for nothing, and waits on.
      if (++waits === 1) return
      setWord(second, OUTER, 1)
      f.equal("threads woken elsewhere", second.wakeAt(INNER, ALL), 0)
      f.equal("threads woken", second.wakeAt(OUTER, 1), 1)
      f.equal("threads woken once more", second.wakeAt(OUTER, 1), 0)
    }
    f.equal("the wait", first.waitAt(OUTER), WaitResult.Woken)
    f.equal("waits", waits, 2)
    f.equal("a wait after that", first.waitAt(OUTER), WaitResult.Changed)
    f.equal("threads that wait", waitersOf(h), 0)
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
    f.equal("threads that wait", waitersOf(h), 0)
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
  "a wait ends for a signal that the C library has put off"(f) {
    const h = new Hand(false)
    const { first } = twoThreads(h)
    const handled = handles(h, first, RAN)
    onFirstWait(first, () => {
      h.world.kernel.critical(h.task.slot, 1)
      send(h)
    })
    f.equal("the wait", first.waitAt(OUTER), WaitResult.Woken)
    f.equal("handlers that ran", handled(), 0)
    f.equal("threads that wait", waitersOf(h), 0)
    f.isWhole(h)
    isInRust(f, h, WAIT)
  },
  "a thread keeps a wake that came before a signal whose handler doesn't run"(f) {
    const h = new Hand(false)
    const { first, second } = twoThreads(h)
    const { kernel } = h.world
    handles(h, first, RAN)
    // Another thread takes the signal first.
    first.place.seat.dispatch = () => {
      f.equal("the signal", kernel.claimSignal(h.task.slot), Signal.INT)
      return 0
    }
    onFirstWait(first, () => {
      f.equal("threads woken", second.wakeAt(OUTER, ALL), 1)
      send(h)
    })
    // Nobody wakes it a second time.
    f.equal("the wait", first.waitAt(OUTER), WaitResult.Woken)
    f.equal("threads that wait", waitersOf(h), 0)
    f.isWhole(h)
    isInRust(f, h, WAIT)
  },
  "an exception ends a wait, and the next one is for another word"(f) {
    const h = new Hand(false)
    const { first, second } = twoThreads(h)
    first.onPark = () => {
      throw new RangeError("Maximum call stack size exceeded.")
    }
    let error: unknown
    try {
      first.waitAt(OUTER)
    } catch (thrown) {
      error = thrown
    }
    f.isTrue("it threw", error instanceof RangeError)
    onFirstWait(first, () => {
      f.equal("threads that wait for the old word", second.wakeAt(OUTER, ALL), 0)
      f.equal("threads that wait for the new one", second.wakeAt(INNER, ALL), 1)
    })
    f.equal("the wait", first.waitAt(INNER), WaitResult.Woken)
    f.equal("threads that wait", waitersOf(h), 0)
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
  "a sleep for a time that is none"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const times: readonly (readonly [seconds: number, nanoseconds: number])[] = [
      [0, NS_PER_SECOND],
      [0, -1],
      [-1, 0],
      [-1, NS_PER_SECOND - 1],
    ]
    for (const isLong of [true, false])
      for (const [seconds, rest] of times)
        f.equal(
          `${seconds} s and ${rest} ns`,
          program.sleepFor(Clock.MONOTONIC, seconds, rest, isLong),
          -Errno.INVAL,
        )
    const last = program.sleepFor(Clock.MONOTONIC, 0, NS_PER_SECOND - 1, false)
    f.equal("the last one of a second, long ago", last, 0)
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
      h.world.kernel.wakeProcess(h.task.slot)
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
    const sets = [() => timing.set(timer, LONG_SLEEP_MS / 2), () => timing.set(timer, undefined)]
    const last = (): void => timing.set(timer, -1)
    program.onPark = () => {
      sleeps.push(sleepsFor(h.task))
      const set = sets.shift() ?? last
      set()
    }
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
      kernel.update(() => {})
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
    for (const child of [forBytes, forRoom]) h.world.calls.close(child, 1)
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
