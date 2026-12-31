/**
 * Where Rust does as Linux does and the TypeScript core did not. That core is a copy that goes when the last call is in Rust, so it
 * keeps its faults. With `LAB_CORE=typescript` each case has to fail, and that shows that it sees the fault.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/repaired.ts [CASE...]`.
 */
// First, because it takes the place of the browser's clock.
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import "./still-clock.ts"
import { expectProgramClosed, openedProgram } from "../program-files.ts"
import { programsFor } from "../../../kernel/worker/starting.ts"
import { ProgramStarts } from "../program-start.ts"
import { setProcessWord, endProcess, forkProcess } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open, Resource, Signal, SignalMode, WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { FROM_THREAD } from "../../../kernel/abi/process.ts"
import {
  MAX_FDS,
  Errno,
  F,
  MAX_THREADS,
  NONE,
  P,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { HandleField, PAGE } from "../../../kernel/tables/store.ts"
import { Change, ALL_CHANGES, Bit } from "../../../kernel/tables/watches.ts"
import { Flag, SIGNAL_RECORD } from "../../../kernel/tables/events.ts"
import {
  defaultTermios,
  Ioctl,
  Lflag,
  PtyFlag,
  TermiosWord,
} from "../../../kernel/tables/termios.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { AT_CWD, LONG, stopClock, USERS, WORKER } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { Core, coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { EventProgram, setOf } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Cases, Findings, runCases } from "./findings.ts"
import {
  closeAtExec,
  closesAtExec,
  dupTo,
  INFINITE,
  kill,
  limitsOf,
  link,
  mkdir,
  pipe,
  rename,
  Rights,
  rmdir,
  setLimits,
  setpgid,
  signal,
  symlink,
  threadExit,
  threadKill,
  unlink,
} from "./programs.ts"
import { Asleep, BUFFER, OUT, Program } from "./program.ts"
import { childOf, NEXT, secondThread, START, thread } from "./relatives.ts"
import { smallCases } from "./repaired-calls.ts"
import { fileCases } from "./repaired-files.ts"
import { socketCases } from "./repaired-sockets.ts"
import { waitCases } from "./repaired-waits.ts"
import "./timers.ts"
import "./with-terminals.ts"
import { chooseCore } from "./version.ts"
import { WatchProgram } from "./watching-program.ts"
import { auditWatches } from "../audit/watches.ts"

const FIRST_THREAD = 1
/** Which of the first processes belong to somebody else than root, and the one that is number 1 where there is one. */
const [FIRST, OWNER, STRANGER] = [0, 1, 3]
const EVERYBODY = -1
/** Two names of one file, and what is said of a name that is gone. Linux says the name that it had before the last word. */
const [FIRST_NAME, SECOND_NAME, REMOVED] = ["/open/a", "/open/d/second", "/ (deleted)"]
const linkOf = (fd: number): string => `/proc/self/fd/${fd}`
/** Where `waitid` writes the time of the child, in nanoseconds. */
const TIME_IN_INFO = 24
const NS_PER_UNIT = 10_000n
/** An hour in the units of 0.01 ms in which the kernel counts. A word of 32 bits has room for 12 of them. */
const HOUR = 360_000_000
const ENDED = WaitOption.EXITED | WaitOption.WUSAGE
/** Signals that the list for programs doesn't have. */
const Rare = { TSTP: 20, TTIN: 21, XCPU: 24, SYS: 31 } as const
/** Limits that are only remembered: how large a core dump may be, and all memory of a program. */
const [CORE, MEMORY] = [4, 9]
/** Signals in a mask of the tables. */
const maskOf = (...signals: readonly number[]): number =>
  signals.reduce((mask, one) => mask | (1 << one), 0)

/** A child in a group of its own, so that its parent can stop it, with two threads that hold back these signals. */
function twoThreads(h: Hand, ...held: readonly number[]): Task {
  const child = childOf(h, h.task)
  setpgid(h, child.pid, child.pid)
  h.world.signals.changeMask(child.slot, MaskChange.Block, maskOf(...held))
  thread(h, child, true)
  return child
}
/** A process that watches files. */
function watching(): readonly [h: Hand, program: WatchProgram] {
  const h = new Hand(false)
  eventsOf(h.world)
  return [h, new WatchProgram(h)]
}
/** Does something as another process. */
function as(h: Hand, task: Task, act: () => void): void {
  const { seat } = h.world
  const { proc } = seat
  seat.proc = task
  act()
  seat.proc = proc
}
/** Whether the first thread was told to end by a signal, and what has stopped the process. */
function isAt(
  f: Findings,
  h: Hand,
  when: string,
  { slot }: Task,
  ends: number,
  stops: number,
): void {
  const { kernel } = h.world
  f.equal(`the signal that ends it ${when}`, kernel.proc(slot, P.Kill), ends)
  f.equal(`the signal that stopped it ${when}`, kernel.proc(slot, P.Stopped), stops)
}
/** The file `/open/a` with a second name in another directory, and what `/proc/self/fd` says of the files that somebody opens. */
class Named {
  readonly h: Hand
  private readonly program: Program
  constructor(
    readonly f: Findings,
    isDurable: boolean,
  ) {
    this.h = new Hand(isDurable)
    this.h.addProc()
    this.program = new Program(this.h)
    this.does("link", link(this.h, FIRST_NAME, SECOND_NAME))
  }
  does(what: string, errno: number): void {
    this.f.equal(what, errno, 0)
  }
  open(path: string, how: Parameters<Hand["open"]>[1] = {}): number {
    const fd = this.h.open(path, how)
    this.f.isTrue(`open ${path}: ${fd}`, fd >= 0)
    return fd
  }
  has(what: string, fd: number, name: string): void {
    this.f.equal(what, this.program.readlink(linkOf(fd)), name)
  }
  /** A start has no descriptor for its file. So its name has to be noted as for a descriptor that was opened by it. */
  isAs(what: string, handle: number, fd: number): void {
    const [seen, right] = [this.noteOf(handle), this.noteOf(this.h.row(fd, F.Target))]
    this.f.equal(`${what}: its file`, seen.inode, right.inode)
    this.f.equal(`${what}: its name`, seen.name, right.name)
  }
  private noteOf(handle: number): { readonly inode: number; readonly name: number } {
    const { store, at } = this.h.world
    const row = at.handle + handle * HandleField.WORDS
    const inode = store[row + HandleField.INODE]!
    if (inode === 0) throw new Error(`handle ${handle} is not open`)
    return { inode, name: store[row + HandleField.DIR_AT]! }
  }
}
/** A file in a volume in memory that has room for `pages` pages. */
class Small {
  readonly h = new Hand(false)
  private readonly program = new Program(this.h)
  private readonly fd: number
  constructor(
    private readonly f: Findings,
    pages: number,
  ) {
    this.h.world.root.mount("/open", pages, 0o777)
    this.fd = this.h.open("/open/new", { flags: Open.CREAT, write: true })
  }
  /** Writes so many bytes of this kind, of which `count` fit. */
  write(byte: number, place: number, length: number, count = length): void {
    const { f, program } = this
    program.fill(byte, length)
    program.list([BUFFER, length])
    const what = `${length} bytes at ${place}`
    f.equal(what, program.writeAt(this.fd, place)!, count === 0 ? Errno.NOSPC : 0)
    if (count > 0) f.equal(`${what}: the count`, program.moved!, count)
  }
  /** Each page of the file has only bytes of one kind. */
  has(...pages: readonly number[]): void {
    const { f, h, program } = this
    program.list([BUFFER, (pages.length + 1) * PAGE])
    f.equal("the read", program.readAt(this.fd, 0)!, 0)
    f.equal("the size", program.moved!, pages.length * PAGE)
    for (const [at, byte] of pages.entries()) {
      const page = program.bytes.subarray(BUFFER + at * PAGE, BUFFER + (at + 1) * PAGE)
      f.equal(
        `page ${at}: another byte`,
        page.findIndex((one) => one !== byte),
        -1,
      )
    }
    f.isWhole(h)
  }
}
const waitsFor = (h: Hand, { slot }: Task): number => {
  const { kernel } = h.world
  return kernel.proc(slot, P.Pending) | kernel.proc(slot, P.Shared)
}

/** What nobody may do from the background of a terminal with `TOSTOP`, and the signal for it. */
const FROM_BACKGROUND = {
  read: [Rare.TTIN, (program: Program, fd: number) => program.readText(fd)],
  write: [Signal.TTOU, (program: Program, fd: number) => program.writeText(fd, "x")],
  "write nothing": [Signal.TTOU, (program: Program, fd: number) => program.writeText(fd, "")],
  change: [
    Signal.TTOU,
    (program: Program, fd: number) => program.ioctl(fd, Ioctl.TCSETS, toStop()),
  ],
} as const
/** What a new terminal has, and that nobody in the background may print. */
function toStop(): Uint8Array {
  const words = defaultTermios()
  words[TermiosWord.LFLAG]! |= Lflag.TOSTOP
  return new Uint8Array(words.buffer)
}

const cases: Cases = {
  "a stop holds, although a deadly signal comes free with it"(f) {
    const h = new Hand(false)
    const both = [Rare.XCPU, Rare.TSTP]
    const child = twoThreads(h, ...both)
    for (const one of both) kill(h, child.pid, one)
    h.world.signals.changeMask(child.slot, MaskChange.Unblock, maskOf(...both))
    isAt(f, h, "after both came free", child, 0, Rare.TSTP)
    kill(h, child.pid, Signal.CONT)
    isAt(f, h, "once it goes on", child, Rare.XCPU, 0)
    f.isWhole(h)
  },
  "a deadly signal waits as long as the process is stopped, unless it is SIGKILL"(f) {
    const h = new Hand(false)
    const [one, other] = [twoThreads(h), twoThreads(h)]
    for (const { pid } of [one, other]) kill(h, pid, Signal.STOP)
    kill(h, one.pid, Signal.TERM)
    isAt(f, h, "while it is stopped", one, 0, Signal.STOP)
    kill(h, one.pid, Signal.CONT)
    isAt(f, h, "once it goes on", one, Signal.TERM, 0)
    kill(h, other.pid, Signal.KILL)
    f.equal("what ends the other", h.world.kernel.proc(other.slot, P.Kill), Signal.KILL)
    f.isWhole(h)
  },
  "a thread takes its own signal before one of its process"(f) {
    const h = new Hand(false)
    const both = [Signal.TERM, Rare.SYS]
    const child = twoThreads(h, ...both)
    as(h, child, () => threadKill(h, FIRST_THREAD, Signal.TERM))
    kill(h, child.pid, Rare.SYS)
    h.world.signals.changeMask(child.slot, MaskChange.Unblock, maskOf(...both))
    isAt(f, h, "after both came free", child, Signal.TERM, 0)
    f.isWhole(h)
  },
  "a signal waits once for the only thread and once for its process"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const mask = maskOf(Signal.INT)
    signal(h, Signal.INT, SignalMode.HANDLE)
    world.signals.changeMask(task.slot, MaskChange.Block, mask)
    threadKill(h, FIRST_THREAD, Signal.INT)
    kill(h, task.pid, Signal.INT)
    world.signals.changeMask(task.slot, MaskChange.Unblock, mask)
    const handled = [1, 2, 3].map(() => world.signals.claimSignal(task.slot))
    f.equal("what the handlers are called for", handled.join(), [Signal.INT, Signal.INT, 0].join())
    f.isWhole(h)
  },
  "a signal says that a thread sent it, also when that one has ended since"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const { kernel } = world
    const program = new Program(h)
    const takes = (what: string, ...told: readonly number[]): void => {
      f.equal(what, program.claimSignal(), told[0])
      f.equal(`who sent ${what}`, program.taken.join(), told.join())
    }
    for (const one of [Signal.INT, Signal.PIPE]) signal(h, one, SignalMode.HANDLE)
    const second = thread(h, task, true)
    as(h, makeTask(second, task.pid, task.slot), () => threadKill(h, FIRST_THREAD, Signal.INT))
    endProcess(kernel, second, THREAD_OVER)
    takes("the signal of the other thread", Signal.INT, FROM_THREAD, task.pid, 0)
    signal(h, Signal.INT, SignalMode.RAISE)
    takes("its own signal", Signal.INT, FROM_THREAD, task.pid, 0)
    kill(h, task.pid, Signal.INT)
    takes("a signal to its process", Signal.INT, 0, 0, 0)
    world.signals.kill(task.pid, Signal.INT)
    takes("one that the host sends", Signal.INT, 0, 0, 0)
    world.signals.tell(task.slot, FIRST_THREAD, Signal.PIPE)
    takes("the signal for a pipe that nobody reads", Signal.PIPE, 0, 0, 0)
    f.isWhole(h)
  },
  "what waits for the first thread alone ends with it when another one starts a program"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const { kernel } = world
    const both = [Signal.INT, Signal.TERM]
    world.signals.changeMask(task.slot, MaskChange.Block, maskOf(...both))
    threadKill(h, FIRST_THREAD, Signal.INT)
    const second = thread(h, task, true)
    kill(h, task.pid, Signal.TERM)
    new ProgramStarts(kernel).replace(second, START, NEXT)
    for (const slot of [second, task.slot]) endProcess(kernel, slot, kernel.exitOf(slot))
    f.equal("what waits for the next program", waitsFor(h, task), maskOf(Signal.TERM))
    f.isWhole(h)
  },
  "what a program ignores from now on doesn't wait any longer"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const all = [Signal.INT, Signal.CHLD, Signal.TERM]
    world.signals.changeMask(task.slot, MaskChange.Block, maskOf(...all))
    for (const one of all) {
      signal(h, one, SignalMode.HANDLE)
      kill(h, task.pid, one)
    }
    f.equal("what waits", waitsFor(h, task), maskOf(...all))
    signal(h, Signal.INT, SignalMode.IGNORE)
    f.equal("what waits without SIGINT", waitsFor(h, task), maskOf(Signal.CHLD, Signal.TERM))
    signal(h, Signal.CHLD, SignalMode.DEFAULT)
    signal(h, Signal.TERM, SignalMode.DEFAULT)
    f.equal("what waits without SIGCHLD", waitsFor(h, task), maskOf(Signal.TERM))
    f.isWhole(h)
  },
  "a thread cannot change its mask after thread_exit"(f) {
    const h = new Hand(false)
    const other = secondThread(h)
    const program = new Program(h)
    program.by = other
    as(h, other, () => f.equal("retire", threadExit(h), 0))
    f.equal("let signals in", program.mask(MaskChange.Set, 0n), -Errno.SRCH)
    f.equal("all signals stay blocked", h.world.kernel.proc(other.slot, P.Blocked), -1)
    f.isWhole(h)
  },
  "a thread that has made its last call leaves its place to another one"(f) {
    const h = new Hand(false)
    const { task, world } = h
    let last = NONE
    for (let i = 0; i < MAX_THREADS; i++) last = thread(h, task, true)
    const start = (): number => world.programs.spawnThread(task.slot, 0, 0)
    f.equal("one more", start(), -Errno.AGAIN)
    as(h, makeTask(last, task.pid, task.slot), () => f.equal("its last call", threadExit(h), 0))
    f.isTrue("another one starts", start() > 0)
    f.equal("one more than that", start(), -Errno.AGAIN)
    f.isWhole(h)
  },
  "a wait tells how long a child and its own children have run"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const program = new Program(h)
    const child = childOf(h, h.task)
    setpgid(h, child.pid, child.pid)
    const second = thread(h, child, true)
    kernel.ran(child.slot, 300)
    kernel.ran(second, 20)
    setProcessWord(kernel, child.slot, P.CpuChildren, 1)
    const tells = (what: string, event: WaitOption): void => {
      const options = event | WaitOption.NOHANG | WaitOption.WUSAGE
      f.equal(`the wait for ${what}`, program.waitid(WaitId.PID, child.pid, options), 0)
      f.equal(`the number of ${what}`, program.view.getInt32(OUT, true), child.pid)
      f.equal(
        `the time of ${what}`,
        program.view.getBigUint64(OUT + TIME_IN_INFO, true),
        3_210_000n,
      )
    }
    kill(h, child.pid, Signal.STOP)
    tells("one that stands still", WaitOption.STOPPED)
    kill(h, child.pid, Signal.KILL)
    for (const slot of [second, child.slot]) endProcess(kernel, slot, kernel.exitOf(slot))
    tells("one that is over", WaitOption.EXITED)
    f.equal("what the parent gets", kernel.proc(h.task.slot, P.CpuChildren), 321)
    f.isWhole(h)
  },
  "a program that a second thread starts goes on with the time of that thread"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const { kernel } = world
    const second = thread(h, task, true)
    kernel.ran(task.slot, 600)
    kernel.ran(second, 100)
    new ProgramStarts(kernel).replace(second, START, NEXT)
    // What follows until it has left is no longer its program's.
    kernel.ran(second, 101)
    for (const slot of [task.slot, second]) endProcess(kernel, slot, kernel.exitOf(slot))
    f.equal("the time of the next program's thread", kernel.timeOf(task.slot, false), 100)
    f.equal("the time of the process", kernel.timeOf(task.slot, true), 701)
    f.isWhole(h)
  },
  "a program that has computed for days leaves all of its time to its parent"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const program = new Program(h)
    const child = childOf(h, h.task)
    const below = childOf(h, child)
    kernel.ran(below.slot, 50 * HOUR + 1)
    endProcess(kernel, below.slot, 0)
    f.equal("its own child", h.world.processes.collect(child.slot, below.pid), 0)
    f.equal("the time of that one", kernel.childrenTime(child.slot), 50 * HOUR + 1)
    const second = thread(h, child, true)
    kernel.ran(child.slot, 20 * HOUR + 2)
    kernel.ran(second, 30 * HOUR + 3)
    new ProgramStarts(kernel).replace(second, START, NEXT)
    for (const slot of [child.slot, second]) endProcess(kernel, slot, kernel.exitOf(slot))
    f.equal("the thread that goes on", kernel.timeOf(child.slot, false), 30 * HOUR + 3)
    f.equal("the process", kernel.timeOf(child.slot, true), 50 * HOUR + 5)
    kill(h, child.pid, Signal.KILL)
    endProcess(kernel, child.slot, kernel.exitOf(child.slot))
    f.equal("the wait", program.waitid(WaitId.PID, child.pid, ENDED), 0)
    const nanoseconds = program.view.getBigUint64(OUT + TIME_IN_INFO, true)
    f.equal("what it tells", Number(nanoseconds / NS_PER_UNIT), 100 * HOUR + 6)
    f.equal("what the parent has", kernel.childrenTime(h.task.slot), 100 * HOUR + 6)
    f.isWhole(h)
  },
  "a wait takes a thread's own signal before one of the process, and tells who sent it"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const program = new Program(h)
    const both = [Signal.INT, Signal.TERM]
    world.signals.changeMask(task.slot, MaskChange.Block, maskOf(...both))
    thread(h, task, true)
    threadKill(h, FIRST_THREAD, Signal.TERM)
    kill(h, task.pid, Signal.INT)
    const set = both.reduce((bits, one) => bits | (1n << BigInt(one - 1)), 0n)
    const takes = (what: string, taken: readonly number[]): void => {
      f.equal(`the wait for ${what}`, program.takeSignal(set, 0n), 0)
      f.equal(what, program.taken.join(), taken.join())
    }
    takes("the thread's own", [Signal.TERM, FROM_THREAD, task.pid, 0])
    takes("the one of the process", [Signal.INT, 0, 0, 0])
    f.isWhole(h)
  },
  "a signalfd has a thread's own signal before one of the process, and tells who sent it"(f) {
    const h = new Hand(false)
    const { task, world } = h
    eventsOf(world)
    const program = new EventProgram(h)
    const both = [Signal.INT, Signal.TERM]
    world.signals.changeMask(task.slot, MaskChange.Block, maskOf(...both))
    thread(h, task, true)
    threadKill(h, FIRST_THREAD, Signal.TERM)
    kill(h, task.pid, Signal.INT)
    const fd = program.signalfd(-1, setOf(...both))!
    const own = `${Signal.TERM} ${FROM_THREAD} ${task.pid} 0`
    f.equal("room for one", program.takeSignals(fd, SIGNAL_RECORD), own)
    f.equal("the one of the process", program.takeSignals(fd), `${Signal.INT} 0 0 0`)
    f.isWhole(h)
  },
  "opening a FIFO with O_TRUNC does not modify it"(f) {
    const [h, program] = watching()
    makeFifo(h.world)
    const fd = program.inotify(Flag.NONBLOCK)!
    f.equal("watch the directory", program.observe(fd, "/open", ALL_CHANGES), 1)
    f.equal("open the FIFO", program.open(FIFO, Rights.BOTH, 0, Open.TRUNC), 0)
    f.equal("only the open", program.news(fd), "1:20 fifo")
    f.isWhole(h)
  },
  "a watch may name no change at all, but no bit that nobody knows"(f) {
    const [h, program] = watching()
    const fd = program.inotify(Flag.NONBLOCK)!
    const [UNMOUNT, UNKNOWN] = [0x2000, 0x1000]
    const asks = (what: string, mask: number, want: number): void =>
      f.equal(what, program.observe(fd, "/open", mask), want)
    asks("a bit that nobody knows", UNKNOWN, -Errno.INVAL)
    asks("the same with a change", UNKNOWN | Change.CREATED, -Errno.INVAL)
    asks("nothing", 0, -Errno.INVAL)
    asks("only once", Bit.ONESHOT, 1)
    asks("only of directories", Bit.ISDIR, 1)
    asks("only that nothing is mounted any more", UNMOUNT, 1)
    asks("only a directory", Bit.ONLYDIR, 1)
    asks("only all below", Bit.RECURSIVE, 1)
    f.equal(
      "only a directory, of a file",
      program.observe(fd, "/open/a", Bit.ONLYDIR),
      -Errno.NOTDIR,
    )
    const { root } = h.world
    f.equal("a new directory", h.world.by.mkdir(h.task, AT_CWD, "/open/new-one", 0o755), 0)
    f.equal("a change that nobody asked for", program.news(fd), Errno.AGAIN)
    f.equal("a watch of it", program.observe(fd, "/open/new-one", Bit.ONLYDIR), 2)
    f.equal("it goes", root.rmdir("/open/new-one"), 0)
    f.equal("the watch goes with it", program.news(fd), `2:${Bit.IGNORED.toString(16)}`)
    f.isWhole(h)
  },
  "a file without a name goes on telling the directory where it was"(f) {
    const [h, program] = watching()
    const [all, there] = [program.inotify(Flag.NONBLOCK)!, program.inotify(Flag.NONBLOCK)!]
    const told = (what: string, inAll: string | number, inThere: string | number): void => {
      f.equal(`${what}, all`, program.news(all), inAll)
      f.equal(`${what}, only of files that are there`, program.news(there), inThere)
    }
    const writes = (fd: number): void => {
      program.list([BUFFER, 1])
      f.equal("write", program.write(fd), 0)
    }
    const nothing = Errno.AGAIN
    const [a, b] = [h.open("/open/a", { write: true }), h.open("/open/b", { write: true })]
    program.observe(all, "/open", ALL_CHANGES)
    for (const path of ["/open", "/open/a"])
      program.observe(there, path, ALL_CHANGES | Bit.EXCL_UNLINK)
    f.equal("a file goes", unlink(h, "/open/a"), 0)
    told("it goes", "1:200 a", "1:200 a, 2:4")
    writes(a)
    told("written", "1:2 a", nothing)
    f.equal("another one takes the place of b", rename(h, `/open/${LONG}`, "/open/b"), 0)
    program.news(all)
    program.news(there)
    writes(b)
    told("the old b is written", "1:2 b", nothing)
    writes(a)
    writes(b)
    told("both are written", "1:2 a, 1:2 b", nothing)
    f.equal("nobody watches a itself", program.forget(there, 2), 0)
    program.news(there)
    f.equal("close", program.close(a), 0)
    told("closed", "1:8 a", nothing)
    f.equal("the tree", program.observe(all, "/", ALL_CHANGES | Bit.RECURSIVE), 2)
    f.equal("only the tree", program.forget(all, 1), 0)
    program.news(all)
    writes(b)
    told("written below the root", "2:2 open/b", nothing)
    f.equal("the end of one", program.close(all), 0)
    f.equal("the end of both", program.close(there), 0)
    f.equal("what is wrong", auditWatches(h.world.kernel).join("; "), "")
    f.isWhole(h)
  },
  "a directory in the place of another one hears nothing of its files"(f) {
    const [h, program] = watching()
    const fd = program.inotify(Flag.NONBLOCK)!
    const make = (path: string): number => mkdir(h, path)
    program.observe(fd, "/open", ALL_CHANGES)
    f.equal("a directory", make("/open/one"), 0)
    const file = h.open("/open/one/file", { write: true, flags: Open.CREAT })
    f.equal("the file goes", unlink(h, "/open/one/file"), 0)
    f.equal("its directory is watched", program.observe(fd, "/open/one", ALL_CHANGES), 2)
    program.list([BUFFER, 1])
    f.equal("write", program.write(file), 0)
    f.isTrue("it is told", String(program.news(fd)).endsWith("2:2 file"))
    f.equal("the directory goes", rmdir(h, "/open/one"), 0)
    f.equal("another one", make("/open/two"), 0)
    f.equal("the new one is watched", program.observe(fd, "/open/two", ALL_CHANGES), 3)
    program.news(fd)
    f.equal("write again", program.write(file), 0)
    f.equal("nothing is told", program.news(fd), Errno.AGAIN)
    f.isWhole(h)
  },
  "nothing is lost when a file is written whose directory is gone"(f) {
    const [h, program] = watching()
    const fd = program.inotify(Flag.NONBLOCK)!
    f.equal("a directory", mkdir(h, "/open/one"), 0)
    const file = h.open("/open/one/file", { write: true, flags: Open.CREAT })
    f.equal("the tree is watched", program.observe(fd, "/open", Change.WRITTEN | Bit.RECURSIVE), 1)
    const writes = (): void => {
      program.list([BUFFER, 1])
      f.equal("write", program.write(file), 0)
    }
    f.equal("the file goes", unlink(h, "/open/one/file"), 0)
    writes()
    f.equal("its directory is there", program.news(fd), "1:2 one/file")
    f.equal("the directory goes", rmdir(h, "/open/one"), 0)
    f.equal("nothing is written yet", program.news(fd), Errno.AGAIN)
    writes()
    f.equal("nobody is told that something is lost", program.news(fd), Errno.AGAIN)
    f.equal("what is wrong", auditWatches(h.world.kernel).join("; "), "")
    f.isWhole(h)
  },
  "a directory that is gone but open hears of its files, and the tree above it doesn't"(f) {
    const [h, program] = watching()
    const fd = program.inotify(Flag.NONBLOCK)!
    for (const path of ["/open/one", "/open/one/two"]) f.equal(path, mkdir(h, path), 0)
    const file = h.open("/open/one/two/file", { write: true, flags: Open.CREAT })
    const directory = h.open("/open/one/two")
    f.isTrue(`it is open: ${directory}`, directory >= 0)
    f.equal("the tree", program.observe(fd, "/open", Change.WRITTEN | Bit.RECURSIVE), 1)
    f.equal("the directory", program.observe(fd, "/open/one/two", Change.WRITTEN), 2)
    f.equal("the file goes", unlink(h, "/open/one/two/file"), 0)
    for (const path of ["/open/one/two", "/open/one"]) f.equal(`${path} goes`, rmdir(h, path), 0)
    program.news(fd)
    program.list([BUFFER, 1])
    f.equal("write", program.write(file), 0)
    f.equal("only the directory is told", program.news(fd), "2:2 file")
    f.equal("it closes", program.close(directory), 0)
    const atClose = program.news(fd)
    program.list([BUFFER, 1])
    f.equal("write again", program.write(file), 0)
    const atWrite = program.news(fd)
    f.equal("the file closes", program.close(file), 0)
    const atEnd = program.news(fd)
    // On Linux the open file keeps the directory that it was opened in, so the watch hears of it until that file closes.
    const why =
      "a removed directory ends with its own last descriptor, and not with that of a file in it"
    const [nothing, ends] = [Errno.AGAIN, `2:${Bit.IGNORED.toString(16)}`]
    f.notYet("the directory closes", atClose, { onLinux: nothing, inRust: ends, why })
    f.notYet("a write after that", atWrite, { onLinux: "2:2 file", inRust: nothing, why })
    f.notYet("the file closes", atEnd, { onLinux: ends, inRust: nothing, why })
    f.equal("what is wrong", auditWatches(h.world.kernel).join("; "), "")
    f.isWhole(h)
  },
  "a read for no bytes says whether there is something to tell"(f) {
    const [h, program] = watching()
    const fd = program.inotify(Flag.NONBLOCK)!
    program.observe(fd, "/open", Change.CREATED)
    const reads = (
      what: string,
      want: number,
      ...pieces: readonly (readonly [number, number])[]
    ): void => {
      program.list(...pieces)
      f.equal(what, program.read(fd), want)
    }
    reads("nothing is there", Errno.AGAIN, [BUFFER, 0])
    f.equal("a new directory", h.world.by.mkdir(h.task, AT_CWD, "/open/new-one", 0o755), 0)
    reads("something is there", Errno.INVAL, [BUFFER, 0])
    reads("two empty pieces", 0, [BUFFER, 0], [BUFFER, 0])
    reads("no piece", 0)
    f.equal("it is still there", program.news(fd), "1:40000100 new-one")
    f.isWhole(h)
  },
  "a limit belongs to the process, and a child begins with it"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const { kernel } = world
    const second = makeTask(thread(h, task, true), task.pid, task.slot)
    const isLimit = (what: string, resource: number, limits: readonly bigint[]): void =>
      f.equal(`the limit ${what}`, String(limitsOf(h, resource)), limits.join())
    isLimit("before anybody sets one", CORE, [INFINITE, INFINITE])
    const endsOne = (child: Task): void => {
      endProcess(kernel, child.slot, 0)
      f.equal("the parent asks", new Program(h).waitid(WaitId.ALL, 0, WaitOption.EXITED), 0)
    }
    const first = childOf(h, task)
    as(h, first, () => f.equal("a child sets one", setLimits(h, CORE, [7n, 8n]), 0))
    endsOne(first)
    const heir = childOf(h, task)
    f.equal("the row of a child after it", heir.slot, first.slot)
    as(h, heir, () => isLimit("of a child after it", CORE, [INFINITE, INFINITE]))
    endsOne(heir)
    as(h, second, () => f.equal("a thread sets one", setLimits(h, CORE, [1n, 1n << 40n]), 0))
    isLimit("that the thread has set", CORE, [1n, 1n << 40n])
    isLimit("of something else", MEMORY, [INFINITE, INFINITE])
    const child = childOf(h, task)
    as(h, child, () => {
      isLimit("of the child", CORE, [1n, 1n << 40n])
      f.equal("the child sets another one", setLimits(h, MEMORY, [2n, 3n]), 0)
      f.equal("and changes this one", setLimits(h, CORE, [0n, 0n]), 0)
      isLimit("that the child has changed", CORE, [0n, 0n])
    })
    isLimit("that the parent still has", CORE, [1n, 1n << 40n])
    isLimit("that only the child has set", MEMORY, [INFINITE, INFINITE])
    endsOne(child)
    const next = childOf(h, task)
    f.equal("the row of the next child", next.slot, child.slot)
    as(h, next, () => {
      isLimit("of the next child", CORE, [1n, 1n << 40n])
      isLimit("that only the last child had", MEMORY, [INFINITE, INFINITE])
    })
    f.isWhole(h)
  },
  "a limit of processes counts the threads and the processes of a user"(f) {
    const h = new Hand(false).as(OWNER)
    const { task, world } = h
    const { kernel } = world
    const limits = (soft: bigint, hard: bigint): number =>
      setLimits(h, Resource.PROCESSES, [soft, hard])
    const refused = (what: string): void => {
      f.equal(`a child ${what}`, forkProcess(kernel, task.slot), -Errno.AGAIN)
      f.equal(
        `a thread ${what}`,
        new ProgramStarts(kernel).spawnThread(task.slot, 0, 0),
        -Errno.AGAIN,
      )
    }
    f.equal("a limit", limits(3n, 4n), 0)
    const child = childOf(h, task)
    const last = thread(h, task, true)
    refused("above the limit")
    as(h, child, () => refused("of a child, above the limit that it got"))
    f.equal("a higher limit", limits(4n, 4n), 0)
    const other = childOf(h, task)
    refused("above the higher limit")
    f.equal("a limit above the highest", limits(4n, 5n), -Errno.PERM)
    endProcess(kernel, other.slot, 0)
    refused("while one that has ended is still there")
    f.equal("the parent asks", new Program(h).waitid(WaitId.ALL, 0, WaitOption.EXITED), 0)
    f.isTrue("another child", forkProcess(kernel, task.slot) > 0)
    as(h, makeTask(last, task.pid, task.slot), () => f.equal("its last call", threadExit(h), 0))
    f.isTrue("a child in place of a thread", forkProcess(kernel, task.slot) > 0)
    h.as(STRANGER)
    f.isTrue("a child of another user", forkProcess(kernel, h.task.slot) > 0)
    f.isWhole(h)
  },
  "no limit of processes holds for root, which may raise all others"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    f.equal("a limit", setLimits(h, Resource.PROCESSES, [1n, 1n]), 0)
    f.isTrue("a child", forkProcess(kernel, h.task.slot) > 0)
    f.equal("a higher one", setLimits(h, Resource.PROCESSES, [2n, 3n]), 0)
    f.equal("no limit", setLimits(h, Resource.PROCESSES, [INFINITE, INFINITE]), 0)
    f.equal("then", String(limitsOf(h, Resource.PROCESSES)), `${INFINITE},${INFINITE}`)
    f.equal("a lower one of descriptors", setLimits(h, Resource.DESCRIPTORS, [1n, 1n]), 0)
    const all = BigInt(MAX_FDS)
    f.equal("the highest", setLimits(h, Resource.DESCRIPTORS, [all, all]), 0)
    f.equal("more than there are", setLimits(h, Resource.DESCRIPTORS, [all, all + 1n]), -Errno.PERM)
    f.isWhole(h)
  },
  "a process may have a limit of no descriptors"(f) {
    const h = new Hand(false)
    f.equal("a file", h.open("/etc"), 0)
    f.equal("no more", setLimits(h, Resource.DESCRIPTORS, [0n, 9n]), 0)
    f.equal("the limit", String(limitsOf(h, Resource.DESCRIPTORS)), "0,9")
    f.equal("another file", h.open("/etc"), -Errno.MFILE)
    f.equal("a copy", h.world.five.dup(0, 0, 0), -Errno.MFILE)
    f.equal(
      "a copy from the first number that is too high",
      h.world.five.dup(0, 1, 0),
      -Errno.INVAL,
    )
    f.equal("more", setLimits(h, Resource.DESCRIPTORS, [2n, 9n]), 0)
    f.equal("a copy then", h.world.five.dup(0, 0, 0), 1)
    f.isWhole(h)
  },
  "a user may ask for the limits of its other processes, and set them"(f) {
    const h = new Hand(false).as(OWNER)
    const [owner, child] = [h.task, childOf(h, h.task)]
    const nobody = 99_999
    f.equal(
      "the limits of a child",
      String(limitsOf(h, CORE, child.pid)),
      `${INFINITE},${INFINITE}`,
    )
    f.equal("another limit for it", setLimits(h, CORE, [5n, 6n], child.pid), 0)
    as(h, child, () => f.equal("its limit", String(limitsOf(h, CORE)), "5,6"))
    f.equal("the own limit", String(limitsOf(h, CORE)), `${INFINITE},${INFINITE}`)
    f.equal("of nobody", limitsOf(h, CORE, nobody), -Errno.SRCH)
    f.equal("of a negative number", limitsOf(h, CORE, -1), -Errno.SRCH)
    f.equal("of nobody, and of nothing", limitsOf(h, 16, nobody), -Errno.SRCH)
    // To a program it seems to be there, and to be root's.
    f.isTrue("nobody has number 1", h.world.kernel.find(1) < 0)
    f.equal("of number 1", limitsOf(h, CORE, 1), -Errno.PERM)
    f.equal("of nothing", limitsOf(h, 16), -Errno.INVAL)
    h.as(STRANGER)
    f.equal("of another user", limitsOf(h, CORE, owner.pid), -Errno.PERM)
    f.equal("a limit for another user", setLimits(h, CORE, [1n, 1n], owner.pid), -Errno.PERM)
    f.isWhole(h)
  },
  "a thread's call from the background looks again when another thread has taken the signal for it"(
    f,
  ) {
    for (const [name, [signal, call]] of Object.entries(FROM_BACKGROUND)) {
      const h = new Hand(false)
      const { calls, kernel } = h.world
      const [shell, program] = [new Program(h), new Program(h)]
      h.world.by.expectSessionLeader(h.task)
      const [, slave] = shell.terminal()
      f.equal("TOSTOP", shell.ioctl(slave, Ioctl.TCSETS, toStop()), 0)
      const job = childOf(h, h.task, WORKER)
      h.world.by.setGroup(h.task, job.pid, job.pid)
      h.world.by.setSignal(job, signal, SignalMode.HANDLE)
      const caller = (program.by = secondThread(h, job))
      const seen = { signal: 0, sleeps: true }
      // The first thread is there before the caller has looked whether a signal waits for it.
      const gone = calls.gone.bind(calls)
      calls.gone = (proc) => {
        seen.signal ||= h.world.signals.claimSignal(job.slot)
        return gone(proc)
      }
      program.onPark = () => {
        seen.sleeps = kernel.proc(caller.slot, P.Wake) === kernel.parkedAt
        throw new Asleep("nobody has more for it")
      }
      call(program, slave)
      f.equal(`${name}: what the first thread takes`, seen.signal, signal)
      f.equal(`${name}: whether the other one sleeps for ever`, seen.sleeps, false)
      f.isWhole(h)
    }
  },
  "a terminal that is only written to doesn't become the one of a session"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const program = new Program(h)
    const terminal = (): number => kernel.proc(h.task.slot, P.Terminal)
    h.world.by.expectSessionLeader(h.task)
    const [, slave] = program.terminal(PtyFlag.WRONLY)
    f.equal("after it was opened", terminal(), 0)
    setProcessWord(kernel, h.task.slot, P.Uid, USERS[OWNER]!.uid)
    f.equal("TIOCSCTTY", program.ioctl(slave, Ioctl.TIOCSCTTY, 0), -Errno.PERM)
    f.equal("after that", terminal(), 0)
    setProcessWord(kernel, h.task.slot, P.Uid, USERS[0]!.uid)
    f.equal("TIOCSCTTY of root", program.ioctl(slave, Ioctl.TIOCSCTTY, 0), 0)
    f.equal("the terminal of root's session", terminal(), 1)
    f.isWhole(h)
  },
  "a signal to everybody is no error, unless there is nobody else"(f) {
    const h = new Hand(false).as(OWNER)
    const { kernel, tasks } = h.world
    const sent = (): number => kill(h, EVERYBODY, Signal.TERM)
    const others = tasks.filter((_, at) => at !== FIRST && at !== OWNER)
    new ProgramStarts(kernel).beFirst(tasks[FIRST]!.slot)
    f.equal("to others, none of which it may signal", sent(), 0)
    for (const { slot } of others) {
      f.equal(`a signal of ${slot}`, kernel.proc(slot, P.Kill), 0)
      endProcess(kernel, slot, 0)
    }
    f.equal("to nobody", sent(), -Errno.SRCH)
    endProcess(kernel, childOf(h, h.task).slot, 0)
    f.equal("to a child that has ended", sent(), 0)
    f.isWhole(h)
  },
  "a flag or a mode without a meaning is refused, and nothing changes"(f) {
    const h = new Hand(false)
    f.equal("a file", h.open("/etc"), 0)
    f.equal("a pipe", pipe(h, 2), -Errno.INVAL)
    for (const flags of [4, 6, -1])
      f.equal(`a copy with ${flags}`, dupTo(h, 0, 1, flags), -Errno.INVAL)
    for (const mode of [3, -1]) f.equal(`the mode ${mode}`, closeAtExec(h, 0, mode), -Errno.INVAL)
    f.equal("whether it closes at exec", closesAtExec(h, 0), 0)
    f.equal("the next file", h.open("/etc"), 1)
    f.isWhole(h)
  },
  // Package managers give one file many names, and programs look for their packages beside the one they opened.
  "an open file has the name that it was opened by, however that was"(f) {
    const n = new Named(f, false)
    const { h } = n
    n.does("symlink", symlink(h, "d/second", "/open/leads"))
    const two = n.open(SECOND_NAME)
    n.has("the first name", n.open(FIRST_NAME), FIRST_NAME)
    n.has("the second name", two, SECOND_NAME)
    n.has("a remembered path", n.open(SECOND_NAME), SECOND_NAME)
    h.look("/open/./d/second")
    n.has("after stat", n.open("/open/./d/second"), SECOND_NAME)
    n.has("through a link", n.open("/open/leads"), SECOND_NAME)
    const create = { flags: Open.CREAT, write: true }
    n.has("through a link, with O_CREAT", n.open("/open/leads", create), SECOND_NAME)
    n.has("from a directory", n.open("second", { dir: n.open("/open/d") }), SECOND_NAME)
    n.has("emptied", n.open(SECOND_NAME, { flags: Open.TRUNC, write: true }), SECOND_NAME)
    n.has("a new file", n.open("/open/fresh", create), "/open/fresh")
    n.has("a copy", dupTo(h, two, 20, 0), SECOND_NAME)
    f.isWhole(h)
  },
  // TypeScript goes on with the program, so an updated file would never show its new bytes to somebody who has it open.
  "an open program of the image reads what somebody has written to its file since"(f) {
    const program = new Program(new Hand(false))
    f.equal("open", program.open("/bin/tool"), 0)
    const reader = program.opened!
    f.equal("open to write", program.open("/bin/tool", Rights.BOTH), 0)
    f.equal("write", program.writeText(program.opened!, "new"), 0)
    f.equal("read", program.readText(reader, 3), "new")
    f.isWhole(program.h)
  },
  "the program that a start keeps has the name that it was found by, also after a move"(f) {
    const n = new Named(f, false)
    const { h } = n
    const { calls, kernel } = h.world
    const programs = programsFor(calls)
    h.chmod(FIRST_NAME, 0o755)
    const [one, two] = [n.open(FIRST_NAME), n.open(SECOND_NAME)]
    const by = new Unfinished(h.task.slot)
    const found = openedProgram(calls, programs.open(h.task, SECOND_NAME, by))
    n.has("the first name", one, FIRST_NAME)
    n.has("the second name", two, SECOND_NAME)
    n.isAs("the open one", found.handle, two)
    n.does("keep", programs.keep(h.task.slot, found.handle))
    const kept = kernel.fileWord(kernel.proc(h.task.slot, P.Uses) - 1, F.Target)
    f.isTrue("a handle of its own is kept", kept !== found.handle)
    n.isAs("the one that is kept", kept, two)
    programs.close(h.task.slot, found.handle, by)
    expectProgramClosed(calls, found.handle)
    n.does("rename", rename(h, SECOND_NAME, "/open/moved"))
    n.has("after a rename", two, "/open/moved")
    n.has("the first name still", one, FIRST_NAME)
    n.isAs("the one that is kept, after a rename", kept, two)
    n.does("unlink", unlink(h, "/open/moved"))
    n.has("after unlink", two, REMOVED)
    n.isAs("the one that is kept, after unlink", kept, two)
    h.world.programs.releaseFiles(h.task.slot)
    f.equal("what the process keeps after that", kernel.proc(h.task.slot, P.Uses), 0)
    expectProgramClosed(calls, kept)
    f.isWhole(h)
  },
  "a move passes the name of an open file on, and a removal or another file takes it away"(f) {
    for (const isDurable of [false, true]) {
      const n = new Named(f, isDurable)
      const { h } = n
      const [one, two, other] = [n.open(FIRST_NAME), n.open(SECOND_NAME), n.open("/open/b")]
      n.does("rename", rename(h, SECOND_NAME, "/open/moved"))
      n.has("after a rename", two, "/open/moved")
      n.has("the other name after that", one, FIRST_NAME)
      n.does("rename", rename(h, "/open/d", "/open/folder"))
      n.does("rename", rename(h, "/open/moved", "/open/folder/moved"))
      n.has("in a directory that was moved", two, "/open/folder/moved")
      n.does("rename", rename(h, "/open/b", "/open/folder/moved"))
      n.has("another file has its place", two, REMOVED)
      n.has("and has that name", other, "/open/folder/moved")
      n.has("the other name still", one, FIRST_NAME)
      n.does("unlink", unlink(h, "/open/folder/moved"))
      n.has("a name that was removed", other, REMOVED)
      n.does("link", link(h, FIRST_NAME, "/open/b"))
      n.has("a new name is not the one it had", two, REMOVED)
      n.does("unlink", unlink(h, FIRST_NAME))
      n.has("a file that has another one left", one, REMOVED)
      f.isWhole(h)
    }
  },
  "the links of `/proc` say the name of an open file and pass it on, also while somebody watches"(
    f,
  ) {
    for (const isWatched of [false, true]) {
      const n = new Named(f, false)
      const { h } = n
      eventsOf(h.world)
      const program = new WatchProgram(h)
      const says = (what: string, fd: number, name: string): void =>
        f.equal(what, program.readlink(linkOf(fd)), name)
      const [first, second] = [n.open(FIRST_NAME), n.open(SECOND_NAME)]
      if (isWatched) {
        const watches = program.inotify()!
        for (const at of ["/open", "/open/d"])
          f.isTrue(`a watch of ${at}`, program.observe(watches, at, ALL_CHANGES)! > 0)
      }
      says("the first", first, FIRST_NAME)
      says("the second", second, SECOND_NAME)
      const again = n.open(linkOf(second))
      const created = n.open(linkOf(second), { flags: Open.CREAT, write: true })
      says("opened again", again, SECOND_NAME)
      says("opened again with O_CREAT", created, SECOND_NAME)
      n.does("rename", rename(h, SECOND_NAME, "/open/moved"))
      for (const fd of [second, again, created]) says("after a rename", fd, "/open/moved")
      n.does("write", program.writeText(created, "x")!)
      n.does("unlink", unlink(h, "/open/moved"))
      // Whoever watches hears the other name of the file, and nobody else may take that for this one.
      n.does("write", program.writeText(created, "x")!)
      for (const fd of [second, again, created]) says("after unlink", fd, "/ (deleted)")
      says("opened again after that", n.open(linkOf(second)), "/ (deleted)")
      says("the first still", first, FIRST_NAME)
      f.isWhole(h)
    }
  },
  "a short write puts the part that fits into a full volume"(f) {
    const small = new Small(f, 4)
    small.write(1, 0, 3 * PAGE)
    small.write(2, 3 * PAGE, 2 * PAGE, PAGE)
    small.has(1, 1, 1, 2)
    small.write(3, 4 * PAGE, 1, 0)
    small.has(1, 1, 1, 2)
  },
  "a write that has room only because it replaces some of its pages goes through"(f) {
    const short = new Small(f, 4)
    short.write(1, 0, 3 * PAGE)
    short.write(2, 2 * PAGE, 2 * PAGE)
    short.has(1, 1, 2, 2)
    const long = new Small(f, 6)
    long.write(1, 0, 4 * PAGE)
    long.write(2, 2 * PAGE, 4 * PAGE)
    long.has(1, 1, 2, 2, 2, 2)
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
const all = { ...cases, ...smallCases, ...fileCases, ...socketCases, ...waitCases }
await runCases(chosen === Core.TYPESCRIPT ? turned(all) : all, () => false)

/** The same cases, each of which has to fail. */
function turned(all: Cases): Cases {
  return Object.fromEntries(
    Object.entries(all).map(([name, run]) => [
      name,
      async (f: Findings) => {
        const own = new Findings()
        try {
          await run(own)
        } catch (error) {
          own.isTrue(String(error), false)
        }
        f.isTrue("it is right in TypeScript too, so it shows no fault", own.wrong.length > 0)
      },
    ]),
  )
}
