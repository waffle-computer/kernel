/** Calls on pipes, signals and processes. */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { Signal, SignalMode, WaitOption } from "../../../kernel/abi/wire.ts"
import { Making, type Order } from "../../../kernel/core/making.ts"
import { type ChildStart, Disposition, MaskChange } from "../../../kernel/tables/process.ts"
import { G, Job, P, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import {
  as,
  CANCEL,
  type Cases,
  joined,
  childOf,
  close,
  isOwn,
  mask,
  neverWaits,
  open,
  OWNER,
  pipe,
  ROOT,
  signals,
  STRANGER,
  thread,
  unlink,
  wait,
} from "./case.ts"
import type { Program } from "./program.ts"

/** Why Linux answers otherwise. */
const MORE_SIGNALS = "there are signals from 32 on too"
const NUMBER_1 = "there always is a number 1"
const TO_ALL = "Waffle has this call only in a system with a number 1"

const STATUS = 5 << 8
const LAST_NUMBER = 32_767
/** More than there can be. */
const ALL = 0xffff
const FIRST_TERMINAL = 0
const NEXT = { path: "/bin/next", args: new Uint8Array(3), name: "next" }
const end = (p: Program, status = STATUS): void => p.kernel.end(p.task.slot, status)
/** `task` was told to stop, and its first thread still runs. */
function isStopping({ kernel, world }: Program, { slot, pid }: Program["task"]): void {
  world.programs.setRunning(slot, true)
  kernel.kill(pid, Signal.STOP)
}
/** Another thread of the caller has started a program, and has left. The first one has still to leave. */
function goesOn(p: Program): void {
  const { kernel } = p
  const slot = thread(p)
  const job = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
  p.world.programs.replace(slot, job, NEXT)
  kernel.end(slot, 0)
}
const forked = (p: Program): unknown => {
  const child = p.fork()
  return typeof child === "number" ? child : `${child.slot} with number ${child.pid}`
}

const spawned =
  (start: Partial<ChildStart>) =>
  (p: Program): unknown => {
    const child = p.spawn(start)
    return typeof child === "number" ? child : `${child.slot} with number ${child.pid}`
  }
/** As the tables have them. */
const inTables = (...some: readonly number[]): number =>
  some.reduce((all, signal) => all | (1 << signal), 0)
/** It handles one signal, ignores another and wants no news of its children, and holds two back. */
function hasSignals(p: Program): void {
  isOwn(p, Signal.INT, SignalMode.HANDLE)
  isOwn(p, Signal.PIPE, SignalMode.IGNORE)
  p.kernel.dispose(p.task.slot, Signal.CHLD, Disposition.Handle, true, true)
  mask(p, MaskChange.Block, Signal.INT, Signal.TERM)
}

const SPAWNS: Cases = {
  "spawn a child that is as its parent": { prepare: hasSignals, call: spawned({}) },
  "spawn a child from a part that no signal cuts short": {
    prepare: (p) => p.kernel.critical(p.task.slot, 1),
    call: spawned({}),
  },
  "spawn a child without some handlers": {
    prepare: hasSignals,
    call: spawned({ defaults: inTables(Signal.INT, Signal.PIPE, Signal.KILL) }),
  },
  "spawn a child that hears of its own children": {
    prepare: hasSignals,
    call: spawned({ defaults: inTables(Signal.CHLD) }),
  },
  "spawn a child with another mask": {
    prepare: hasSignals,
    call: spawned({ mask: inTables(Signal.PIPE, Signal.KILL, Signal.STOP) }),
  },
  "spawn a child that holds nothing back": { prepare: hasSignals, call: spawned({ mask: 0 }) },
  "spawn a child with a session": { call: spawned({ beginsSession: true }) },
  "spawn a child with a session, without the terminal of its parent": {
    prepare: (p) => p.setProcessWord(p.task.slot, P.Terminal, FIRST_TERMINAL + 1),
    call: spawned({ beginsSession: true }),
  },
  "spawn a child that has the name of its parent": {
    prepare: (p) => p.world.programs.runs(p.task.slot, NEXT),
    call: spawned({}),
  },
  "spawn a child with a group": { call: spawned({ group: 0 }) },
  "spawn a child in the group of another one": {
    prepare: (p) => {
      const { pid } = childOf(p)
      p.call("setpgid", pid, pid)
    },
    call: (p) => spawned({ group: p.children[0]!.pid })(p),
  },
  "spawn a child of a thread": {
    prepare: (p) => {
      const slot = thread(p)
      p.as(makeTask(slot, p.task.pid, p.task.slot))
      mask(p, MaskChange.Block, Signal.TERM)
    },
    call: spawned({ group: 0 }),
  },
  "spawn a child when all numbers have rows": {
    prepare: (p) => {
      while (typeof p.fork() !== "number");
    },
    call: spawned({ beginsSession: true }),
  },
}

const PIPES: Cases = {
  "make a pipe": { call: (p) => pipe(p) },
  "make a pipe that closes at exec": {
    prepare: (p) => open(p, "/etc"),
    call: (p) => pipe(p, 1),
  },
  "write a little": { prepare: (p) => pipe(p), call: (p) => p.write(1, 101) },
  "write several pieces": { prepare: (p) => pipe(p), call: (p) => p.write(1, 101, 0, 3000) },
  "write more than the small ring holds": {
    prepare: (p) => {
      pipe(p)
      p.write(1, 3000)
    },
    call: (p) => p.write(1, 3000),
  },
  "write much": { prepare: (p) => pipe(p), call: (p) => p.write(1, 5000) },
  "write into a full pipe": {
    prepare: (p) => {
      pipe(p)
      p.write(1, 65_536)
    },
    call: (p) => p.write(1, 100),
  },
  "write into a full pipe without waiting": {
    unlikeLinux: "a pipe is full there when all of its pages are in use",
    prepare: (p) => {
      pipe(p)
      neverWaits(p, 1)
      p.write(1, 65_000)
    },
    call: (p) => p.write(1, 5000),
  },
  "write what nobody reads": {
    prepare: (p) => {
      pipe(p)
      close(p, 0)
      isOwn(p, Signal.PIPE, SignalMode.IGNORE)
    },
    call: (p) => p.write(1, 100),
  },
  "write what somebody waits for": {
    prepare: (p) => {
      pipe(p)
      as(p, childOf(p), () => p.read(0, 100))
    },
    call: (p) => p.write(1, 100),
  },
  "read a part": {
    prepare: (p) => {
      pipe(p)
      p.write(1, 3000)
    },
    call: (p) => p.read(0, 100),
  },
  "read everything into several pieces": {
    prepare: (p) => {
      pipe(p)
      p.write(1, 3000)
    },
    call: (p) => p.read(0, 1001, 4000),
  },
  "read over the end of the ring": {
    prepare: (p) => {
      pipe(p)
      p.write(1, 3000)
      p.read(0, 2000)
      p.write(1, 3000)
    },
    call: (p) => p.read(0, 4096),
  },
  "read what is not there yet": { prepare: (p) => pipe(p), call: (p) => p.read(0, 100) },
  "read at the end": {
    prepare: (p) => {
      pipe(p)
      close(p, 1)
    },
    call: (p) => p.read(0, 100),
  },
}

const SIGNALS: Cases = {
  "block a signal": { call: (p) => mask(p, MaskChange.Block, Signal.INT) },
  "block another signal": {
    prepare: (p) => mask(p, MaskChange.Block, Signal.INT),
    call: (p) => mask(p, MaskChange.Block, Signal.TERM),
  },
  "let one signal in and block another": {
    prepare: (p) => mask(p, MaskChange.Block, Signal.INT),
    call: (p) => mask(p, MaskChange.Set, Signal.TERM, Signal.KILL),
  },
  "change the mask in no way that there is": {
    call: (p) => p.call("signal_mask", 7, signals(1)),
  },
  "uncover a signal that is handled": {
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.INT)
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      p.kernel.kill(p.task.pid, Signal.INT)
    },
    call: (p) => mask(p, MaskChange.Unblock, Signal.INT),
  },
  "uncover a signal that is ignored": {
    prepare: (p) => {
      isOwn(p, Signal.INT, SignalMode.IGNORE)
      mask(p, MaskChange.Block, Signal.INT)
      p.kernel.kill(p.task.pid, Signal.INT)
    },
    call: (p) => mask(p, MaskChange.Unblock, Signal.INT),
  },
  "uncover a signal that is deadly": {
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.INT)
      p.kernel.kill(p.task.pid, Signal.INT)
    },
    call: (p) => mask(p, MaskChange.Unblock, Signal.INT),
  },
}

const NOBODY = 31_999
const EVERYBODY = -1
const kill = (p: Program, pid: number, signal: number): unknown => p.call("kill", pid, signal)
/** Sends `signal` to the first child. */
const send =
  (signal: number) =>
  (p: Program): unknown =>
    kill(p, p.children[0]!.pid, signal)
const sendAll =
  (signal: number) =>
  (p: Program): unknown =>
    p.call("kill_group", p.children[0]!.pid, signal)
/** Children of the caller in one group. */
function group(p: Program, count = 3): void {
  for (let i = 0; i < count; i++) p.call("setpgid", childOf(p).pid, p.children[0]!.pid)
}
const ownedBy = (p: Program, { slot }: Program["task"], user: number): void =>
  p.setProcessWord(slot, P.Uid, user)
/** What the first child does. */
const child =
  (call: (p: Program) => unknown) =>
  (p: Program): unknown => {
    const { task } = p
    const result = p.as(p.children[0]!) && call(p)
    p.as(task)
    return result
  }
/** The first child has only a thread left that no Worker has begun, and an open file. */
function almostOver(p: Program, path = "/open/a"): void {
  as(p, childOf(p), () => {
    open(p, path)
    thread(p, false)
    end(p, THREAD_OVER)
  })
}
/** Its names are worked out, and no file in it has room of its own. */
const PROC: Order = {
  kind: Making.MOUNT,
  path: "/proc",
  mode: 0o555,
  pages: 0,
  isComputed: true,
}
const KILLS: Cases = {
  "send a signal": { prepare: childOf, call: send(Signal.TERM) },
  "ask whether a child is there": { prepare: childOf, call: send(0) },
  "send a signal that there is not": {
    unlikeLinux: MORE_SIGNALS,
    prepare: childOf,
    call: send(32),
  },
  "send a signal below 0": { prepare: childOf, call: send(-1) },
  "send a signal to nobody": { call: (p) => kill(p, NOBODY, Signal.TERM) },
  "send a signal to a number below 0": { call: (p) => kill(p, -7, Signal.TERM) },
  "send a signal to number 1, which is not there": {
    unlikeLinux: NUMBER_1,
    call: (p) => kill(p, 1, Signal.TERM),
  },
  "ask for number 1, which is not there": { call: (p) => kill(p, 1, 0) },
  "send oneself a signal": { call: (p) => kill(p, 0, Signal.TERM) },
  "send oneself a signal that is held back": {
    prepare: (p) => mask(p, MaskChange.Block, Signal.TERM),
    call: (p) => kill(p, p.task.pid, Signal.TERM),
  },
  "send a signal that is handled": {
    prepare: (p) => as(p, childOf(p), () => isOwn(p, Signal.TERM, SignalMode.HANDLE)),
    call: send(Signal.TERM),
  },
  "send a signal that is ignored": {
    prepare: (p) => as(p, childOf(p), () => isOwn(p, Signal.TERM, SignalMode.IGNORE)),
    call: send(Signal.TERM),
  },
  "send SIGCHLD": {
    prepare: (p) => as(p, childOf(p), () => isOwn(p, Signal.CHLD, SignalMode.HANDLE)),
    call: send(Signal.CHLD),
  },
  "send a signal to one that has ended": {
    prepare: (p) => p.kernel.end(childOf(p).slot, STATUS),
    call: send(Signal.TERM),
  },
  "stop a child": { prepare: childOf, call: send(Signal.STOP) },
  "stop a child that runs": {
    prepare: (p) => p.world.programs.setRunning(childOf(p).slot, true),
    call: send(Signal.STOP),
  },
  "let a child go on": {
    prepare: (p) => p.kernel.kill(childOf(p).pid, Signal.STOP),
    call: send(Signal.CONT),
  },
  "end a child that is stopped": {
    prepare: (p) => p.kernel.kill(childOf(p).pid, Signal.STOP),
    call: send(Signal.KILL),
  },
  "send a signal to a program with threads": {
    prepare: (p) => as(p, childOf(p), () => [thread(p), thread(p, false)]),
    call: send(Signal.TERM),
  },
  "end a program whose last thread has not begun": {
    isInPieces: true,
    prepare: (p) => almostOver(p),
    call: send(Signal.TERM),
  },
  "end a program whose last thread has not begun, with a file of /proc": {
    isInPieces: true,
    prepare: (p) => {
      p.world.root.mkdir(PROC.path)
      p.world.root.make(PROC)
      almostOver(p, "/proc/uptime")
    },
    call: send(Signal.TERM),
  },
  "stop a program before its next one": {
    prepare: (p) => as(p, childOf(p), () => goesOn(p)),
    call: send(Signal.STOP),
  },
  "end a program before its next one": {
    prepare: (p) => as(p, childOf(p), () => goesOn(p)),
    call: send(Signal.TERM),
  },
  "send a signal to somebody else's program": {
    prepare: (p) => ownedBy(p, childOf(p), 1000),
    call: child((p) => kill(p, p.world.tasks[STRANGER]!.pid, Signal.TERM)),
  },
  "send a signal to one's own": {
    prepare: (p) => ownedBy(p, childOf(p), 1000),
    call: child((p) => kill(p, p.world.tasks[OWNER]!.pid, Signal.TERM)),
  },
  "let one of the same session go on": {
    prepare: (p) => ownedBy(p, childOf(p), 1000),
    call: child((p) => kill(p, p.world.tasks[ROOT]!.pid, Signal.CONT)),
  },
  "end one of the same session": {
    prepare: (p) => ownedBy(p, childOf(p), 1000),
    call: child((p) => kill(p, p.world.tasks[ROOT]!.pid, Signal.TERM)),
  },
  "send everybody a signal without a number 1": {
    unlikeLinux: TO_ALL,
    call: (p) => kill(p, EVERYBODY, Signal.TERM),
  },
  "send everybody a signal": {
    prepare: (p) => p.world.programs.beFirst(p.world.tasks[STRANGER]!.slot),
    call: (p) => kill(p, EVERYBODY, Signal.TERM),
  },
  "send everybody that one may a signal": {
    prepare: (p) => {
      p.world.programs.beFirst(p.world.tasks[STRANGER]!.slot)
      for (const user of [1000, 1000, 1001]) ownedBy(p, childOf(p), user)
      p.kernel.end(childOf(p).slot, STATUS)
    },
    call: child((p) => kill(p, EVERYBODY, Signal.TERM)),
  },
  // One after the other, because a group can have more members than one change has room for.
  "send a group a signal": { isInPieces: true, prepare: group, call: sendAll(Signal.TERM) },
  "stop a group": { isInPieces: true, prepare: group, call: sendAll(Signal.STOP) },
  "ask whether a group is there": { prepare: group, call: sendAll(0) },
  "send a group a signal that there is not": {
    unlikeLinux: MORE_SIGNALS,
    prepare: group,
    call: sendAll(32),
  },
  "send the own group a signal": {
    prepare: group,
    call: (p) => p.call("kill_group", 0, Signal.TERM),
  },
  "send a signal to a group without members": {
    call: (p) => p.call("kill_group", NOBODY, Signal.TERM),
  },
  "send a group a signal, and one may only some": {
    isInPieces: true,
    prepare: (p) => {
      group(p)
      for (const task of p.children.slice(0, 2)) ownedBy(p, task, 1000)
    },
    call: child((p) => p.call("kill_group", 0, Signal.TERM)),
  },
  "send a group a signal, and one may none": {
    prepare: (p) => {
      group(p)
      childOf(p)
      ownedBy(p, p.children[3]!, 1000)
    },
    call: (p) => {
      const { task } = p
      const result = p.as(p.children[3]!) && sendAll(Signal.TERM)(p)
      p.as(task)
      return result
    },
  },
  "ask for a process": {
    prepare: childOf,
    call: (p) => p.call("probe_process", p.children[0]!.pid),
  },
  "ask for nobody": { call: (p) => p.call("probe_process", NOBODY) },
}

/** The caller has held back SIGINT, and one has come. */
function heldBack(p: Program): void {
  mask(p, MaskChange.Block, Signal.INT)
  p.kernel.kill(p.task.pid, Signal.INT)
}
/** What each signal does now. */
const asked = (p: Program): string =>
  [Signal.INT, Signal.CHLD, CANCEL].map((signal) => isOwn(p, signal, SignalMode.QUERY)).join()
const changed =
  (signal: number, mode: number) =>
  (p: Program): string =>
    `${isOwn(p, signal, mode)}: ${asked(p)}`
/** The second thread of the caller makes its last call. */
function retire(p: Program): unknown {
  const { task, kernel } = p
  const result = p.as(makeTask(kernel.threadOf(task.slot, 2), task.pid, task.slot)).leave()
  p.as(task)
  return result
}
const numbers = (p: Program): string =>
  [p.call("thread_id"), ...[1, 2, 3, 4].map((one) => p.call("thread_id_of", one))].join()
const HANDLERS: Cases = {
  "handle a signal": { call: changed(Signal.INT, SignalMode.HANDLE) },
  "ignore a signal": { call: changed(Signal.INT, SignalMode.IGNORE) },
  "handle a signal no more": {
    prepare: (p) => isOwn(p, Signal.INT, SignalMode.HANDLE),
    call: changed(Signal.INT, SignalMode.DEFAULT),
  },
  "ignore a signal that was handled": {
    prepare: (p) => isOwn(p, Signal.INT, SignalMode.HANDLE),
    call: changed(Signal.INT, SignalMode.IGNORE),
  },
  "handle the end of a thread": { call: changed(CANCEL, SignalMode.HANDLE) },
  "handle SIGCHLD, but not when a child stops": {
    call: changed(Signal.CHLD, SignalMode.HANDLE | 0x100),
  },
  "leave no ended children": { call: changed(Signal.CHLD, SignalMode.DEFAULT | 0x200) },
  "handle SIGKILL": { call: changed(Signal.KILL, SignalMode.HANDLE) },
  "handle a signal of real time": {
    call: (p) => isOwn(p, 40, SignalMode.HANDLE),
  },
  "do something with a signal that there is not": {
    call: (p) => p.call("signal", Signal.INT, 77),
  },
  "take the handler from a signal that waits": {
    prepare: (p) => {
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      heldBack(p)
    },
    call: changed(Signal.INT, SignalMode.DEFAULT),
  },
  "raise a signal": { call: (p) => isOwn(p, Signal.TERM, SignalMode.RAISE) },
  "raise a signal that is held back": {
    prepare: (p) => mask(p, MaskChange.Block, Signal.TERM),
    call: (p) => isOwn(p, Signal.TERM, SignalMode.RAISE),
  },
  "raise a signal that is ignored": {
    prepare: (p) => isOwn(p, Signal.TERM, SignalMode.IGNORE),
    call: (p) => isOwn(p, Signal.TERM, SignalMode.RAISE),
  },
  "raise a stop": {
    prepare: (p) => isOwn(p, Signal.CONT, SignalMode.HANDLE),
    call: (p) => isOwn(p, Signal.STOP, SignalMode.RAISE),
  },
  "raise a signal in a thread": {
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.TERM)
      thread(p)
    },
    call: (p) => isOwn(p, Signal.TERM, SignalMode.RAISE),
  },
}

const THREADS: Cases = {
  "the numbers of threads": { prepare: (p) => [thread(p), thread(p, false)], call: numbers },
  "the number of a thread below 1": {
    call: (p) => p.call("thread_id_of", 0),
  },
  "send a thread a signal": {
    prepare: (p) => thread(p),
    call: (p) => p.call("thread_kill", 2, Signal.TERM),
  },
  "send a thread a signal that all hold back": {
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.TERM)
      thread(p)
    },
    call: (p) => p.call("thread_kill", 2, Signal.TERM),
  },
  "ask whether a thread is there": {
    prepare: (p) => thread(p),
    call: (p) => [p.call("thread_kill", 2, 0), p.call("thread_kill", 3, 0)].join(),
  },
  "send a thread a signal that there is not": {
    prepare: (p) => thread(p),
    call: (p) => p.call("thread_kill", 2, 40),
  },
  "the last call of a thread": {
    prepare: (p) => thread(p),
    call: (p) => `${retire(p)}: ${numbers(p)}`,
  },
  "the last call of a thread that has to end": {
    prepare: (p) => {
      p.world.programs.setRunning(thread(p), true)
      p.kernel.kill(p.task.pid, Signal.TERM)
    },
    // Rust ends the thread at the end of this call, and TypeScript with its next one.
    call: (p) => void retire(p),
  },
  "the last call of a thread, made by the first": { call: (p) => p.leave() },
}

/** Where threads wait, and where nobody does. */
const [WORD, OTHER_WORD] = [64, 128] as const
/** So many threads wait for one word, the last one that was made first. */
function sleepers(p: Program, count: number): void {
  const slots = Array.from({ length: count }, () => thread(p))
  for (const slot of slots.toReversed())
    as(p, makeTask(slot, p.task.pid, p.task.slot), () => p.waitAt(WORD))
}
const FUTEXES: Cases = {
  "wait for a word": { needsThreads: true, call: (p) => p.waitAt(WORD) },
  // It counts as a waiter before it looks at the word.
  "wait for a word for no time": {
    needsThreads: true,
    isInPieces: true,
    call: (p) => p.waitAt(WORD, 0n),
  },
  "wait for a word where there is none": {
    needsThreads: true,
    call: (p) => [p.waitAt(WORD + 2), p.waitAt(p.bytes.length)].join(),
  },
  "wake nobody": { needsThreads: true, call: (p) => p.wakeAt(WORD, ALL) },
  "wake none of several": {
    needsThreads: true,
    prepare: (p) => sleepers(p, 2),
    call: (p) => p.wakeAt(WORD, 0),
  },
  "wake the one that has waited longest": {
    needsThreads: true,
    prepare: (p) => sleepers(p, 3),
    call: (p) => p.wakeAt(WORD, 1),
  },
  "wake all": {
    needsThreads: true,
    prepare: (p) => sleepers(p, 3),
    call: (p) => p.wakeAt(WORD, ALL),
  },
  "wake those who wait for another word": {
    needsThreads: true,
    prepare: (p) => sleepers(p, 1),
    call: (p) => p.wakeAt(OTHER_WORD, ALL),
  },
  "wake somebody in another process": {
    needsThreads: true,
    prepare: (p) => as(p, childOf(p), () => p.waitAt(WORD)),
    call: (p) => p.wakeAt(WORD, ALL),
  },
}

const moved = (p: Program, pid: number, to: number): unknown => p.call("setpgid", pid, to)
const GROUPS: Cases = {
  "the own number": { call: (p) => [p.call("getpid"), p.call("process_id")].join() },
  "the number of the parent": {
    prepare: childOf,
    call: child((p) => p.call("parent_process_id")),
  },
  "the number of a parent that has ended": {
    prepare: (p) => {
      const one = childOf(p)
      as(p, one, () => childOf(p))
      p.kernel.end(one.slot, STATUS)
    },
    call: (p) => {
      const { task } = p
      const result = p.as(p.children[1]!) && p.call("parent_process_id")
      p.as(task)
      return result
    },
  },
  "the number of the parent of number 1": {
    prepare: (p) => p.world.programs.beFirst(p.task.slot),
    call: (p) => p.call("parent_process_id"),
  },
  "the own group and session": { call: (p) => [p.call("getpgid", 0), p.call("getsid", 0)].join() },
  "the group and session of a child": {
    prepare: (p) => group(p, 1),
    call: (p) => ["getpgid", "getsid"].map((name) => p.call(name, p.children[0]!.pid)).join(),
  },
  "the group and session of nobody": {
    call: (p) => [p.call("getpgid", NOBODY), p.call("getsid", NOBODY)].join(),
  },
  "a session of its own": { prepare: childOf, call: child((p) => p.call("setsid")) },
  "a session of its own, which it has": {
    prepare: (p) => as(p, childOf(p), () => p.call("setsid")),
    call: child((p) => p.call("setsid")),
  },
  "a session while others are in the group": {
    prepare: (p) => group(p),
    call: child((p) => p.call("setsid")),
  },
  "a group of its own": { prepare: childOf, call: child((p) => moved(p, 0, 0)) },
  "a child in a group of its own": {
    prepare: childOf,
    call: (p) => moved(p, p.children[0]!.pid, 0),
  },
  "a child in the group of another": {
    prepare: (p) => [group(p), childOf(p)],
    call: (p) => moved(p, p.children[3]!.pid, p.children[0]!.pid),
  },
  "a child in a group that is not there": {
    prepare: childOf,
    call: (p) => moved(p, p.children[0]!.pid, NOBODY),
  },
  "a child in a group of another session": {
    prepare: (p) => {
      as(p, childOf(p), () => p.call("setsid"))
      childOf(p)
    },
    call: (p) => moved(p, p.children[1]!.pid, p.children[0]!.pid),
  },
  "a child of another session": {
    prepare: (p) => as(p, childOf(p), () => p.call("setsid")),
    call: (p) => moved(p, p.children[0]!.pid, p.task.pid),
  },
  "a child that runs a program of its own": {
    prepare: (p) => p.setProcessWord(childOf(p).slot, P.Executed, 1),
    call: (p) => moved(p, p.children[0]!.pid, 0),
  },
  "the leader of a session in another group": { call: (p) => moved(p, 0, 0) },
  "somebody else in a group": { call: (p) => moved(p, p.world.tasks[OWNER]!.pid, 0) },
  "nobody in a group": { call: (p) => moved(p, NOBODY, 0) },
  "a group below 0": { prepare: childOf, call: (p) => moved(p, p.children[0]!.pid, -1) },
}

const PROCESSES: Cases = {
  fork: { call: forked },
  "fork in a process that has begun a program": {
    prepare: (p) => p.world.programs.prepareExec(p.task.slot),
    call: forked,
  },
  "fork with open files": {
    prepare: (p) => {
      pipe(p)
      open(p, "/etc")
      open(p, "/open/a")
      p.call("fd_dup", 0, 20, 0)
    },
    call: forked,
  },
  "fork into a row that was used": {
    prepare: (p) => {
      const child = childOf(p)
      as(p, child, () => {
        for (let i = 0; i < 9; i++) open(p, "/etc")
      })
      p.kernel.end(child.slot, 0)
      wait(p)
    },
    call: forked,
  },
  "fork with the last number": {
    prepare: (p) => {
      p.world.words[G.NextPid] = LAST_NUMBER
    },
    call: forked,
  },
  "fork when all numbers have rows": {
    prepare: (p) => {
      while (typeof p.fork() !== "number");
    },
    call: forked,
  },
  "fork of one that has to end": {
    prepare: (p) => p.kernel.kill(p.task.pid, Signal.KILL),
    call: forked,
  },
  // These children belong to root. TypeScript always writes uid 0 and ignores unknown option bits.
  // `core/repaired-calls.ts` checks both differences against Linux.
  "wait for one that has ended": {
    prepare: (p) => p.kernel.end(childOf(p).slot, STATUS),
    call: (p) => wait(p),
  },
  "wait for one of two by its number": {
    prepare: (p) => {
      for (const child of [childOf(p), childOf(p)]) p.kernel.end(child.slot, STATUS)
    },
    call: (p) => wait(p, WaitOption.EXITED, p.children[1]!.pid),
  },
  "wait, and let it be": {
    prepare: (p) => p.kernel.end(childOf(p).slot, STATUS),
    call: (p) => wait(p, WaitOption.EXITED | WaitOption.NOWAIT),
  },
  "wait for one that has stopped": {
    prepare: (p) => p.kernel.kill(childOf(p).pid, Signal.STOP),
    call: (p) => wait(p, WaitOption.STOPPED),
  },
  "wait for one that still runs after its second stop": {
    prepare: (p) => {
      const child = childOf(p)
      p.kernel.kill(child.pid, Signal.STOP)
      p.kernel.kill(child.pid, Signal.CONT)
      isStopping(p, child)
    },
    call: (p) => wait(p, WaitOption.STOPPED | WaitOption.CONTINUED | WaitOption.NOHANG),
  },
  "wait for one that goes on": {
    prepare: (p) => childOf(p),
    call: (p) => wait(p, WaitOption.EXITED | WaitOption.NOHANG),
  },
  "wait until one ends": { prepare: (p) => childOf(p), call: (p) => wait(p) },
  "wait without children": { call: (p) => wait(p) },
}

const ENDS: Cases = {
  exit: { isLost: true, call: (p) => end(p) },
  "exit with open files": {
    isLost: true,
    prepare: (p) => {
      open(p, "/etc")
      open(p, "/open/a")
      unlink(p, "/open/a")
      open(p, "/home/u/file")
      p.call("fd_dup", 2, 9, 0)
    },
    call: (p) => end(p),
  },
  "exit with pipes": {
    isLost: true,
    prepare: (p) => {
      pipe(p)
      p.write(1, 3000)
      pipe(p)
      p.write(3, 60_000)
      childOf(p)
      close(p, 0)
      close(p, 3)
    },
    call: (p) => end(p),
  },
  "exit with both ends of a pipe": {
    isLost: true,
    prepare: (p) => {
      pipe(p)
      p.write(1, 3000)
    },
    call: (p) => end(p),
  },
  "exit with children": {
    isLost: true,
    prepare: (p) => {
      const [one, two] = [childOf(p), childOf(p), childOf(p)]
      p.kernel.end(one!.slot, 0)
      p.kernel.kill(two!.pid, Signal.STOP)
    },
    call: (p) => end(p),
  },
  "exit of the last that holds a group": {
    isLost: true,
    prepare: (p) => {
      const [one, two] = [childOf(p), childOf(p)]
      for (const { pid } of [one, two]) p.call("setpgid", pid, one.pid)
      p.kernel.kill(two.pid, Signal.STOP)
    },
    call: (p) => end(p),
  },
  "exit that ends a stopped one with an unlinked file": {
    isLost: true,
    prepare: (p) => {
      const child = childOf(p)
      p.call("setpgid", child.pid, child.pid)
      as(p, child, () => open(p, "/open/a"))
      unlink(p, "/open/a")
      p.kernel.kill(child.pid, Signal.STOP)
    },
    call: (p) => end(p),
  },
  "exit whose parent does not ask": {
    isLost: true,
    prepare: (p) => as(p, ROOT, () => isOwn(p, Signal.CHLD, SignalMode.IGNORE)),
    call: (p) => end(p),
  },
  "exit whose parent is told": {
    isLost: true,
    prepare: (p) => as(p, ROOT, () => isOwn(p, Signal.CHLD, SignalMode.HANDLE)),
    call: (p) => end(p),
  },
  "exit whose parent waits": {
    isLost: true,
    prepare: (p) => as(p, ROOT, () => wait(p)),
    call: (p) => end(p),
  },
  "exit whose parent goes on with another program": {
    isLost: true,
    prepare: (p) =>
      as(p, ROOT, () => {
        isOwn(p, Signal.CHLD, SignalMode.HANDLE)
        goesOn(p)
      }),
    call: (p) => end(p),
  },
  "exit whose parent goes on with a program that is told later": {
    isLost: true,
    prepare: (p) =>
      as(p, ROOT, () => {
        mask(p, MaskChange.Block, Signal.CHLD)
        goesOn(p)
      }),
    call: (p) => end(p),
  },
  "exit that ends a stopped one before its next program": {
    isLost: true,
    prepare: (p) => {
      const child = childOf(p)
      p.call("setpgid", child.pid, child.pid)
      p.kernel.kill(child.pid, Signal.STOP)
      as(p, child, () => goesOn(p))
    },
    call: (p) => end(p),
  },
  "exit with threads": {
    isLost: true,
    prepare: (p) => {
      thread(p)
      thread(p, false)
    },
    call: (p) => end(p),
  },
  "end of the thread that a stop waits for": {
    isLost: true,
    prepare: (p) => {
      thread(p)
      isStopping(p, p.task)
    },
    call: (p) => end(p, THREAD_OVER),
  },
  "end of the first thread": {
    isLost: true,
    prepare: (p) => thread(p),
    call: (p) => end(p, THREAD_OVER),
  },
}

export const PROCESS_CASES: Cases = joined(
  SPAWNS,
  PIPES,
  SIGNALS,
  KILLS,
  HANDLERS,
  THREADS,
  FUTEXES,
  GROUPS,
  PROCESSES,
  ENDS,
)
