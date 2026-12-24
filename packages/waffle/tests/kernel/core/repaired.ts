/**
 * Where Rust does as Linux does and the TypeScript core did not. That core is a copy that goes when the last call is in Rust, so it
 * keeps its faults. With `LAB_CORE=typescript` each case has to fail, and that shows that it sees the fault.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/repaired.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Signal, SignalMode, WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { FROM_THREAD } from "../../../kernel/core-ts/combined/calls.ts"
import { MaskChange } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Errno, Job, MAX_THREADS, NONE, P, Task } from "../core.ts"
import { stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, Findings, runCases } from "./findings.ts"
import { kill, setpgid, signal, threadExit, threadKill } from "./programs.ts"
import { OUT, Program } from "./program.ts"
import { childOf, thread } from "./relatives.ts"
import "./timers.ts"
import { chooseCore } from "./version.ts"

const FIRST_THREAD = 1
/** Where `waitid` writes the time of the child, in nanoseconds. */
const TIME_IN_INFO = 24
/** Signals that the list for programs doesn't have. */
const Rare = { TSTP: 20, XCPU: 24, SYS: 31 } as const
/** Signals in a mask of the tables. */
const maskOf = (...signals: readonly number[]): number =>
  signals.reduce((mask, one) => mask | (1 << one), 0)

/** What a thread starts. */
const START = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
const NEXT = { path: "/bin/next", args: new Uint8Array(4), name: "next" }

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
