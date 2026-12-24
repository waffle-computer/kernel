/** Calls on pipes, signals and processes. */
import { Signal, SignalMode, WaitOption } from "../../../kernel/abi/wire.ts"
import { G, Job, MaskChange, THREAD_OVER } from "../core.ts"
import {
  as,
  type Cases,
  close,
  neverWaits,
  open,
  pipe,
  ROOT,
  thread,
  unlink,
  wait,
} from "./case.ts"
import type { Program } from "./program.ts"

const STATUS = 5 << 8
const LAST_NUMBER = 32_767
/** What `sigprocmask` gets: the signals 1 to 64, a bit each. */
const signals = (...some: readonly number[]): Uint8Array =>
  new Uint8Array(
    BigUint64Array.of(some.reduce((all, signal) => all | (1n << BigInt(signal - 1)), 0n)).buffer,
  )
const mask = (p: Program, how: MaskChange, ...some: readonly number[]): unknown =>
  p.call("signal_mask", how, signals(...some))
const isOwn = (p: Program, signal: number, mode: SignalMode): unknown =>
  p.call("signal", signal, mode)
const end = (p: Program, status = STATUS): void => p.kernel.end(p.task.slot, status)
const childOf = (p: Program): Exclude<ReturnType<Program["fork"]>, number> => {
  const child = p.fork()
  if (typeof child === "number") throw new Error(`no child: ${child}`)
  return child
}
/** `task` was told to stop, and its first thread still runs. */
function isStopping({ kernel }: Program, { slot, pid }: Program["task"]): void {
  kernel.setRunning(slot, true)
  kernel.kill(pid, Signal.STOP)
}
/** Another thread of the caller has started a program, and has left. The first one has still to leave. */
function goesOn(p: Program): void {
  const { kernel } = p
  const slot = thread(p)
  const job = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
  kernel.replace(slot, job)
  kernel.end(slot, 0)
}
const forked = (p: Program): unknown => {
  const child = p.fork()
  return typeof child === "number" ? child : `${child.slot} with number ${child.pid}`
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
    notInRust: true,
    call: (p) => p.call("signal_mask", 7, signals(1)),
  },
  "uncover a signal that is handled": {
    notInRust: true,
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.INT)
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      p.kernel.kill(p.task.pid, Signal.INT)
    },
    call: (p) => mask(p, MaskChange.Unblock, Signal.INT),
  },
  "uncover a signal that is ignored": {
    notInRust: true,
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.INT)
      p.kernel.kill(p.task.pid, Signal.INT)
      isOwn(p, Signal.INT, SignalMode.IGNORE)
    },
    call: (p) => mask(p, MaskChange.Unblock, Signal.INT),
  },
  "uncover a signal that is deadly": {
    notInRust: true,
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.INT)
      p.kernel.kill(p.task.pid, Signal.INT)
    },
    call: (p) => mask(p, MaskChange.Unblock, Signal.INT),
  },
  "send a signal": {
    notInRust: true,
    prepare: (p) => childOf(p),
    call: (p) => p.call("kill", p.children[0]!.pid, Signal.TERM),
  },
}

const PROCESSES: Cases = {
  fork: { call: forked },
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
    notInRust: true,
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
    notInRust: true,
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

export const PROCESS_CASES: Cases = { ...PIPES, ...SIGNALS, ...PROCESSES, ...ENDS }
