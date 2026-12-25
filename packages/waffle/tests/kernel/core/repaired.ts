/**
 * Where Rust does as Linux does and the TypeScript core did not. That core is a copy that goes when the last call is in Rust, so it
 * keeps its faults. With `LAB_CORE=typescript` each case has to fail, and that shows that it sees the fault.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/repaired.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Resource, Signal, SignalMode, WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { FROM_THREAD } from "../../../kernel/core-ts/combined/calls.ts"
import { MAX_FDS } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { MaskChange } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import {
  defaultTermios,
  Ioctl,
  Lflag,
  PtyFlag,
  TermiosWord,
} from "../../../kernel/core-ts/terminals/kernel/termios.ts"
import { PTY_MAJOR } from "../../../kernel/core-ts/terminals/kernel/tty.ts"
import { Disposition, Errno, MAX_THREADS, NONE, P, Task, THREAD_OVER } from "../core.ts"
import { stopClock, USERS, WORKER } from "../world.ts"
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
  pipe,
  setLimits,
  setpgid,
  signal,
  threadExit,
  threadKill,
} from "./programs.ts"
import { Asleep, OUT, Program } from "./program.ts"
import { childOf, NEXT, secondThread, START, thread } from "./relatives.ts"
import "./timers.ts"
import "./with-terminals.ts"
import { chooseCore } from "./version.ts"

const FIRST_THREAD = 1
/** Which of the first processes belong to somebody else than root. */
const [OWNER, STRANGER] = [1, 3]
/** Where `waitid` writes the time of the child, in nanoseconds. */
const TIME_IN_INFO = 24
/** Signals that the list for programs doesn't have. */
const Rare = { HUP: 1, TSTP: 20, TTIN: 21, XCPU: 24, SYS: 31 } as const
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
const waitsFor = (h: Hand, { slot }: Task): number => {
  const { kernel } = h.world
  return kernel.proc(slot, P.Pending) | kernel.proc(slot, P.Shared)
}

/** What nobody may do from the background of a terminal with `TOSTOP`, and the signal for it. */
const FROM_BACKGROUND = {
  read: [Rare.TTIN, (program: Program, fd: number) => program.readText(fd)],
  write: [Signal.TTOU, (program: Program, fd: number) => program.writeText(fd, "x")],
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
      kernel.setsid(h.task.slot)
      const [, slave] = shell.terminal()
      f.equal("TOSTOP", shell.ioctl(slave, Ioctl.TCSETS, toStop()), 0)
      const job = childOf(h, h.task, WORKER)
      kernel.setpgid(h.task.slot, job.slot, job.pid)
      kernel.dispose(job.slot, signal, Disposition.Handle, false)
      const caller = (program.by = secondThread(h, job))
      const seen = { signal: 0, sleeps: true }
      // The first thread is there before the caller has looked whether a signal waits for it.
      const gone = calls.gone.bind(calls)
      calls.gone = (proc) => {
        seen.signal ||= kernel.claimSignal(job.slot)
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
    kernel.setsid(h.task.slot)
    const [, slave] = program.terminal(PtyFlag.WRONLY)
    f.equal("after it was opened", terminal(), 0)
    kernel.setProc(h.task.slot, P.Uid, USERS[OWNER]!.uid)
    f.equal("TIOCSCTTY", program.ioctl(slave, Ioctl.TIOCSCTTY, 0), -Errno.PERM)
    f.equal("after that", terminal(), 0)
    kernel.setProc(h.task.slot, P.Uid, USERS[0]!.uid)
    f.equal("TIOCSCTTY of root", program.ioctl(slave, Ioctl.TIOCSCTTY, 0), 0)
    f.equal("the terminal of root's session", terminal(), 1)
    f.isWhole(h)
  },
  "the name of a terminal leads nowhere without its master, and to an error while that is locked"(
    f,
  ) {
    for (const isLocked of [false, true]) {
      const h = new Hand(false)
      const program = new Program(h)
      const name = "/open/terminal"
      const opens = (when: string, want: number): void =>
        f.equal(`${when}, locked in the end: ${isLocked}`, h.open(name), want)
      // It leads a session, so it gets the terminal, and hears of the end of that.
      h.world.kernel.dispose(h.task.slot, Rare.HUP, Disposition.Ignore, false)
      f.equal(`make ${name}`, h.world.files.device(name, PTY_MAJOR), 0)
      opens("before there is one", -Errno.NOENT)
      const [master, slave] = program.terminal(PtyFlag.NOCTTY)
      opens("with its master", slave + 1)
      const lock = (byte: number): number | undefined =>
        program.ioctl(master, Ioctl.TIOCSPTLCK, new Uint8Array([byte, 0, 0, 0]))
      f.equal("lock it", lock(1), 0)
      opens("while it is locked", -Errno.IO)
      if (!isLocked) f.equal("unlock it", lock(0), 0)
      f.equal("close the master", program.close(master), 0)
      opens("without its master, with the other side open", -Errno.NOENT)
      f.isWhole(h)
    }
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
