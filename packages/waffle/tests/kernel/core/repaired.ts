/**
 * Where Rust does as Linux does and the TypeScript core did not. That core is a copy that goes when the last call is in Rust, so it
 * keeps its faults. With `LAB_CORE=typescript` each case has to fail, and that shows that it sees the fault.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/repaired.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open, Resource, Signal, SignalMode, WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { FROM_THREAD } from "../../../kernel/core-ts/combined/calls.ts"
import { MAX_FDS } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { MaskChange, WaitFor } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import {
  Errno,
  F,
  MAX_THREADS,
  NONE,
  P,
  ProgramFiles,
  StoreErrno,
  Task,
  THREAD_OVER,
  Unfinished,
} from "../core.ts"
import { stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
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
  pipe,
  rename,
  setLimits,
  setpgid,
  signal,
  symlink,
  threadExit,
  threadKill,
  unlink,
} from "./programs.ts"
import { OUT, Program } from "./program.ts"
import { childOf, NEXT, START, thread } from "./relatives.ts"
import "./timers.ts"
import { chooseCore } from "./version.ts"

const FIRST_THREAD = 1
/** Which of the first processes belong to somebody else than root, and the one that is number 1 where there is one. */
const [FIRST, OWNER, STRANGER] = [0, 1, 3]
const EVERYBODY = -1
/** Two names of one file, and what is said of a name that is gone. */
const [FIRST_NAME, SECOND_NAME, REMOVED] = ["/open/a", "/open/d/second", "removed"]
/** Where `waitid` writes the time of the child, in nanoseconds. */
const TIME_IN_INFO = 24
const NS_PER_UNIT = 10_000n
/** An hour in the units of 0.01 ms in which the kernel counts. A word of 32 bits has room for 12 of them. */
const HOUR = 360_000_000
const ENDED = WaitOption.EXITED | WaitOption.WUSAGE
/** Signals that the list for programs doesn't have. */
const Rare = { TSTP: 20, XCPU: 24, SYS: 31 } as const
/** Limits that are only remembered: how large a core dump may be, and all memory of a program. */
const [CORE, MEMORY] = [4, 9]
/** Signals in a mask of the tables. */
const maskOf = (...signals: readonly number[]): number =>
  signals.reduce((mask, one) => mask | (1 << one), 0)

/** A child in a group of its own, so that its parent can stop it, with two threads that hold back these signals. */
function twoThreads(h: Hand, ...held: readonly number[]): Task {
  const child = childOf(h, h.task)
  setpgid(h, child.pid, child.pid)
  h.world.kernel.changeMask(child.slot, MaskChange.Block, maskOf(...held))
  thread(h, child, true)
  return child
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
  constructor(
    readonly f: Findings,
    isDurable: boolean,
  ) {
    this.h = new Hand(isDurable)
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
    this.isOf(what, this.h.row(fd, F.Target), name)
  }
  isOf(what: string, handle: number, name: string): void {
    const { files } = this.h.world
    const said = files.pathOfOpen(files.inoOf(handle), handle)
    this.f.equal(what, said === -StoreErrno.NOENT ? REMOVED : said, name)
  }
}
const waitsFor = (h: Hand, { slot }: Task): number => {
  const { kernel } = h.world
  return kernel.proc(slot, P.Pending) | kernel.proc(slot, P.Shared)
}

const cases: Cases = {
  "a stop holds, although a deadly signal comes free with it"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const both = [Rare.XCPU, Rare.TSTP]
    const child = twoThreads(h, ...both)
    for (const one of both) kill(h, child.pid, one)
    kernel.changeMask(child.slot, MaskChange.Unblock, maskOf(...both))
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
    h.world.kernel.changeMask(child.slot, MaskChange.Unblock, maskOf(...both))
    isAt(f, h, "after both came free", child, Signal.TERM, 0)
    f.isWhole(h)
  },
  "a signal waits once for the only thread and once for its process"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const mask = maskOf(Signal.INT)
    signal(h, Signal.INT, SignalMode.HANDLE)
    world.kernel.changeMask(task.slot, MaskChange.Block, mask)
    threadKill(h, FIRST_THREAD, Signal.INT)
    kill(h, task.pid, Signal.INT)
    world.kernel.changeMask(task.slot, MaskChange.Unblock, mask)
    const handled = [1, 2, 3].map(() => world.kernel.claimSignal(task.slot))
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
    as(h, new Task(second, task.pid, task.slot), () => threadKill(h, FIRST_THREAD, Signal.INT))
    kernel.end(second, THREAD_OVER)
    takes("the signal of the other thread", Signal.INT, FROM_THREAD, task.pid, 0)
    signal(h, Signal.INT, SignalMode.RAISE)
    takes("its own signal", Signal.INT, FROM_THREAD, task.pid, 0)
    kill(h, task.pid, Signal.INT)
    takes("a signal to its process", Signal.INT, 0, 0, 0)
    kernel.kill(task.pid, Signal.INT)
    takes("one that TypeScript sends", Signal.INT, 0, 0, 0)
    kernel.tell(task.slot, FIRST_THREAD, Signal.PIPE)
    takes("the signal for a pipe that nobody reads", Signal.PIPE, 0, 0, 0)
    f.isWhole(h)
  },
  "what waits for the first thread alone ends with it when another one starts a program"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const { kernel } = world
    const both = [Signal.INT, Signal.TERM]
    kernel.changeMask(task.slot, MaskChange.Block, maskOf(...both))
    threadKill(h, FIRST_THREAD, Signal.INT)
    const second = thread(h, task, true)
    kill(h, task.pid, Signal.TERM)
    kernel.replace(second, START, NEXT)
    for (const slot of [second, task.slot]) kernel.end(slot, kernel.exitOf(slot))
    f.equal("what waits for the next program", waitsFor(h, task), maskOf(Signal.TERM))
    f.isWhole(h)
  },
  "what a program ignores from now on doesn't wait any longer"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const all = [Signal.INT, Signal.CHLD, Signal.TERM]
    world.kernel.changeMask(task.slot, MaskChange.Block, maskOf(...all))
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
  "a thread that has made its last call leaves its place to another one"(f) {
    const h = new Hand(false)
    const { task, world } = h
    let last = NONE
    for (let i = 0; i < MAX_THREADS; i++) last = thread(h, task, true)
    const start = (): number => world.kernel.spawnThread(task.slot, 0, 0)
    f.equal("one more", start(), -Errno.AGAIN)
    as(h, new Task(last, task.pid, task.slot), () => f.equal("its last call", threadExit(h), 0))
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
    kernel.setTime(child.slot, 300)
    kernel.setTime(second, 20)
    kernel.setProc(child.slot, P.CpuChildren, 1)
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
    for (const slot of [second, child.slot]) kernel.end(slot, kernel.exitOf(slot))
    tells("one that is over", WaitOption.EXITED)
    f.equal("what the parent gets", kernel.proc(h.task.slot, P.CpuChildren), 321)
    f.isWhole(h)
  },
  "a program that a second thread starts goes on with the time of that thread"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const { kernel } = world
    const second = thread(h, task, true)
    kernel.setTime(task.slot, 600)
    kernel.setTime(second, 100)
    kernel.replace(second, START, NEXT)
    // What follows until it has left is no longer its program's.
    kernel.setTime(second, 101)
    for (const slot of [task.slot, second]) kernel.end(slot, kernel.exitOf(slot))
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
    kernel.setTime(below.slot, 50 * HOUR + 1)
    kernel.end(below.slot, 0)
    f.equal("its own child", kernel.wait(child.slot, WaitFor.Any, 0, false, new Int32Array(2)), 0)
    f.equal("the time of that one", kernel.childrenTime(child.slot), 50 * HOUR + 1)
    const second = thread(h, child, true)
    kernel.setTime(child.slot, 20 * HOUR + 2)
    kernel.setTime(second, 30 * HOUR + 3)
    kernel.replace(second, START, NEXT)
    for (const slot of [child.slot, second]) kernel.end(slot, kernel.exitOf(slot))
    f.equal("the thread that goes on", kernel.timeOf(child.slot, false), 30 * HOUR + 3)
    f.equal("the process", kernel.timeOf(child.slot, true), 50 * HOUR + 5)
    kill(h, child.pid, Signal.KILL)
    kernel.end(child.slot, kernel.exitOf(child.slot))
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
    world.kernel.changeMask(task.slot, MaskChange.Block, maskOf(...both))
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
  "a limit belongs to the process, and a child begins with it"(f) {
    const h = new Hand(false)
    const { task, world } = h
    const { kernel } = world
    const second = new Task(thread(h, task, true), task.pid, task.slot)
    const isLimit = (what: string, resource: number, limits: readonly bigint[]): void =>
      f.equal(`the limit ${what}`, String(limitsOf(h, resource)), limits.join())
    isLimit("before anybody sets one", CORE, [INFINITE, INFINITE])
    const endsOne = (child: Task): void => {
      kernel.end(child.slot, 0)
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
      f.equal(`a child ${what}`, kernel.fork(task.slot), -Errno.AGAIN)
      f.equal(`a thread ${what}`, kernel.spawnThread(task.slot, 0, 0), -Errno.AGAIN)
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
    kernel.end(other.slot, 0)
    refused("while one that has ended is still there")
    f.equal("the parent asks", new Program(h).waitid(WaitId.ALL, 0, WaitOption.EXITED), 0)
    f.isTrue("another child", kernel.fork(task.slot) > 0)
    as(h, new Task(last, task.pid, task.slot), () => f.equal("its last call", threadExit(h), 0))
    f.isTrue("a child in place of a thread", kernel.fork(task.slot) > 0)
    h.as(STRANGER)
    f.isTrue("a child of another user", kernel.fork(h.task.slot) > 0)
    f.isWhole(h)
  },
  "no limit of processes holds for root, which may raise all others"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    f.equal("a limit", setLimits(h, Resource.PROCESSES, [1n, 1n]), 0)
    f.isTrue("a child", kernel.fork(h.task.slot) > 0)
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
  "a signal to everybody is no error, unless there is nobody else"(f) {
    const h = new Hand(false).as(OWNER)
    const { kernel, tasks } = h.world
    const sent = (): number => kill(h, EVERYBODY, Signal.TERM)
    const others = tasks.filter((_, at) => at !== FIRST && at !== OWNER)
    kernel.beFirst(tasks[FIRST]!.slot)
    f.equal("to others, none of which it may signal", sent(), 0)
    for (const { slot } of others) {
      f.equal(`a signal of ${slot}`, kernel.proc(slot, P.Kill), 0)
      kernel.end(slot, 0)
    }
    f.equal("to nobody", sent(), -Errno.SRCH)
    kernel.end(childOf(h, h.task).slot, 0)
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
  "the program that a start keeps has the name that it was found by, also after a move"(f) {
    const n = new Named(f, false)
    const { h } = n
    const { calls, kernel } = h.world
    const programs = new ProgramFiles(calls)
    h.chmod(FIRST_NAME, 0o755)
    const found = programs.open(h.task, SECOND_NAME, new Unfinished(h.task.slot))
    if (typeof found === "number") throw new Error(`no program: ${found}`)
    n.isOf("the open one", found.handle, SECOND_NAME)
    n.does("keep", programs.keep(h.task.slot, found.handle))
    const kept = kernel.fileWord(kernel.proc(h.task.slot, P.Uses) - 1, F.Target)
    n.isOf("the one that is kept", kept, SECOND_NAME)
    programs.close(h.task.slot, found.handle)
    n.does("rename", rename(h, SECOND_NAME, "/open/moved"))
    n.isOf("after a rename", kept, "/open/moved")
    kernel.releaseFiles(h.task.slot)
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
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(chosen === Core.TYPESCRIPT ? turned(cases) : cases, () => false)

/** The same cases, each of which has to fail. */
function turned(all: Cases): Cases {
  return Object.fromEntries(
    Object.entries(all).map(([name, run]) => [
      name,
      async (f: Findings) => {
        const own = new Findings()
        await run(own)
        f.isTrue("it is right in TypeScript too, so it shows no fault", own.wrong.length > 0)
      },
    ]),
  )
}
