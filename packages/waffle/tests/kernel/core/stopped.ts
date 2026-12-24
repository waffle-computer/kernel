/**
 * A Worker that ends in the middle of `fork`, `exit`, `wait`, `pipe`, `read` or `write`, tried at every step. Another Worker
 * then undoes or finishes the change, and ends the programs of the lost one. The same is asked of both versions of the core.
 */
import { EINTR, Open, WaitOption } from "../../../kernel/abi/wire.ts"
import { endEverybody } from "../../../kernel/core-ts/combined/kernel/first.ts"
import { DupFlag } from "../../../kernel/core-ts/combined/core/five.ts"
import { LAST_PID } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { DiskState } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Ctl } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import { LockMode } from "../../../kernel/core-ts/terminals/kernel/locks.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { type Stop, tryAll } from "../../../../../lab/combined/core/stops.ts"
import {
  BLOCK_BYTES,
  Disposition,
  G,
  Head,
  Job,
  KEPT_BLOCKS,
  NONE,
  P,
  PROC_BASE,
  ProcState,
  Signal,
  Task,
  THREAD_OVER,
  W,
  WORKER_BASE,
} from "../core.ts"
import {
  broken,
  clock,
  copyOf,
  differences,
  newWorker,
  OTHER,
  restore,
  type Tables,
  tablesOf,
  WORKER,
} from "../world.ts"
import { auditAdded, Command, FIFO, Flock, makeFifo } from "./added.ts"
import { flock, handles, lock, open, pipe, read, Rights, wait, waits, write } from "./programs.ts"
import { Timing } from "./timers.ts"
import { epollsOf, Watching } from "./watching.ts"

class Stopped extends Error {}

const TIMER_BYTES = 8
const LONG_MS = 1e9

// ---- Processes ----

/** A child of the calling process, in the Worker that is not lost. */
function child(h: Hand, worker: number = OTHER): Task {
  const { kernel } = h.world
  const slot = kernel.fork(h.task.slot)
  if (slot < 0) throw new Error(`fork: ${slot}`)
  const task = new Task(slot, kernel.proc(slot, P.Pid))
  kernel.setProc(slot, P.Worker, worker)
  return task
}
function thread(h: Hand, runs: boolean): number {
  const { kernel } = h.world
  kernel.addModule(0, Job.Thread)
  kernel.begin()
  kernel.setIdle(false)
  const { slot } = h.task
  const number = kernel.spawnThread(slot, 0, 0)
  if (number < 0) throw new Error(`a thread: ${number}`)
  h.task.threaded = true
  if (!runs) return NONE
  const at = kernel.nextJob()
  if (at === NONE) throw new Error("nobody took the thread")
  kernel.finishJob(at)
  return at
}
function going(h: Hand, act: (task: Task) => void, task: Task): void {
  const { proc } = h.world.seat
  h.world.seat.proc = task
  act(task)
  h.world.seat.proc = proc
}

/** Somebody else takes all blocks that are to be had. What comes back gives them back. */
function takeBlocks(h: Hand): () => void {
  const { kernel, at, words } = h.world
  const bytes = (at.blocks - KEPT_BLOCKS - words[G.Blocks]!) * BLOCK_BYTES
  const first = kernel.reserve(child(h).slot, bytes)
  if (first === NONE) throw new Error("the blocks are not free")
  return () => kernel.releaseBlocks(first, bytes)
}

const LOCKED = "/open/a"
/** The caller and another process each have the same file open, as the first descriptor. */
function opened(h: Hand): Task {
  const other = child(h)
  open(h, LOCKED, Rights.BOTH)
  going(h, () => open(h, LOCKED, Rights.BOTH), other)
  return other
}
/** Another process waits for all bytes of that file. */
function waitsForAll(h: Hand, other: Task): void {
  going(h, () => waits(() => lock(h, 0, Command.SET_WAIT, LockMode.WRITE, [0, 0])), other)
}
/** A signal waits for the caller, and the call that it makes next ends with that. */
function interrupted(h: Hand): void {
  h.world.kernel.dispose(h.task.slot, Signal.INT, Disposition.Handle, false)
  h.world.kernel.kill(h.task.pid, Signal.INT)
}

/** The thread that a case has made. */
const LAST = { at: NONE }
/** What is made in one step. */
const single: Readonly<Record<string, Stop>> = {
  fork: { call: (h) => h.world.kernel.fork(h.task.slot) },
  "fork with open files": {
    prepare: (h) => {
      pipe(h)
      h.open("/etc")
      h.open("/open/a")
      h.world.five.dup(0, 20, 0)
    },
    call: (h) => h.world.kernel.fork(h.task.slot),
  },
  "fork into a row that was used": {
    prepare: (h) => {
      const one = child(h)
      going(
        h,
        () => {
          for (let i = 0; i < 9; i++) h.open("/etc")
        },
        one,
      )
      h.world.kernel.end(one.slot, 0)
      wait(h)
    },
    call: (h) => h.world.kernel.fork(h.task.slot),
  },
  "fork with the last number": {
    prepare: (h) => {
      h.world.words[G.NextPid] = LAST_PID
    },
    call: (h) => h.world.kernel.fork(h.task.slot),
  },
  "fork in a thread": {
    prepare: (h) => {
      LAST.at = thread(h, true)
    },
    call: (h) => h.world.kernel.fork(LAST.at),
  },
  pipe: { call: (h) => pipe(h) },
  "pipe that closes at exec": { prepare: (h) => void h.open("/etc"), call: (h) => pipe(h, 1) },
  // One descriptor is free, so the second end takes back what the first has changed.
  "pipe that gets only one descriptor": {
    prepare: (h) => h.world.kernel.setProc(h.task.slot, P.FileLimit, 1),
    call: (h) => pipe(h),
    quiet: true,
  },
  "make a file while the disk Worker sleeps": {
    prepare: ({ world: { words, at } }) => void (words[at.base + Head.DISK_IDLE] = DiskState.IDLE),
    call: (h) => h.open("/open/new-one", { flags: Open.CREAT, write: true }),
    several: true,
  },
  "write a little": { prepare: (h) => void pipe(h), call: (h) => write(h, 1, 100) },
  "write several pieces": { prepare: (h) => void pipe(h), call: (h) => write(h, 1, 100, 0, 3000) },
  "write more than the small ring holds": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
    },
    call: (h) => write(h, 1, 3000),
  },
  "write much": { prepare: (h) => void pipe(h), call: (h) => write(h, 1, 5000) },
  "write of several steps in a thread": {
    prepare: (h) => {
      pipe(h)
      thread(h, true)
    },
    call: (h) => write(h, 1, 16_384),
    several: true,
  },
  "write that has to wait": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
    },
    call: (h) => waits(() => write(h, 1, 100)),
  },
  "write in a thread that has to wait": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
      thread(h, true)
    },
    call: (h) => waits(() => write(h, 1, 100)),
  },
  "read in a thread that has to wait": {
    prepare: (h) => {
      pipe(h)
      thread(h, true)
    },
    call: (h) => waits(() => read(h, 0, 100)),
  },
  "write that an epoll of an epoll hears of": {
    prepare: (h) => {
      pipe(h)
      const watching = new Watching(h)
      const [inner, outer] = [watching.create(), watching.create()]
      watching.control(inner, Ctl.ADD, 0)
      watching.control(outer, Ctl.ADD, inner)
      going(h, () => watching.sleepOn(outer), child(h))
    },
    call: (h) => {
      epollsOf(h.world.kernel)
      write(h, 1, 100)
    },
    wakes: true,
  },
  "read that an epoll hears of": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
      const watching = new Watching(h)
      // Two that want to write, so that the list has more than one.
      for (const epoll of [watching.create(), watching.create()]) {
        watching.control(epoll, Ctl.ADD, 1, Ready.Out)
        going(h, () => watching.sleepOn(epoll), child(h))
      }
    },
    call: (h) => {
      epollsOf(h.world.kernel)
      read(h, 0, 5000)
    },
    wakes: true,
  },
  "read of a timer that is due": {
    prepare: (h) => {
      const timing = new Timing(h)
      const timer = timing.create()
      going(h, () => waits(() => read(h, timer, TIMER_BYTES)), child(h))
      const watching = new Watching(h)
      watching.control(watching.create(), Ctl.ADD, timer)
      // Its period is so long that every try finds it due once.
      timing.set(timer, -1, LONG_MS)
    },
    call: (h) => {
      epollsOf(h.world.kernel)
      new Timing(h)
      read(h, 0, TIMER_BYTES)
    },
    wakes: true,
  },
  "read of a timer that has to wait": {
    prepare: (h) => {
      const timing = new Timing(h)
      timing.set(timing.create(), LONG_MS)
      thread(h, true)
    },
    call: (h) => {
      new Timing(h)
      waits(() => read(h, 0, TIMER_BYTES))
    },
  },
  "open a FIFO that nobody has, and wait": {
    prepare: (h) => makeFifo(h.world),
    call: (h) => waits(() => open(h, FIFO, Rights.READ)),
    several: true,
  },
  "open the other end of a FIFO": {
    prepare: (h) => {
      makeFifo(h.world)
      going(h, () => waits(() => open(h, FIFO, Rights.READ)), child(h))
    },
    call: (h) => open(h, FIFO, Rights.WRITE),
    several: true,
    wakes: true,
  },
  "open both ends of a FIFO": {
    prepare: (h) => makeFifo(h.world),
    call: (h) => open(h, FIFO, Rights.BOTH),
  },
  "a handler ends an open of a FIFO that waits": {
    prepare: (h) => {
      makeFifo(h.world)
      interrupted(h)
    },
    call: (h) => {
      handles(h, Signal.INT)
      const fd = open(h, FIFO, Rights.READ)
      if (fd !== -EINTR) throw new Error(`the open ended with ${fd}`)
    },
    several: true,
  },
  "close the last of a FIFO": {
    prepare: (h) => {
      makeFifo(h.world)
      open(h, FIFO, Rights.BOTH)
      write(h, 0, 5000)
    },
    call: (h) => h.world.five.close(0),
  },
  "close the end of a FIFO that somebody reads": {
    prepare: (h) => {
      makeFifo(h.world)
      const reader = child(h)
      going(h, () => waits(() => open(h, FIFO, Rights.READ)), reader)
      open(h, FIFO, Rights.WRITE)
      going(h, () => waits(() => read(h, 0, 100)), reader)
    },
    call: (h) => h.world.five.close(0),
    wakes: true,
  },
  "write into a FIFO": {
    prepare: (h) => {
      makeFifo(h.world)
      open(h, FIFO, Rights.BOTH)
    },
    call: (h) => write(h, 0, 100),
  },
  "read from a FIFO": {
    prepare: (h) => {
      makeFifo(h.world)
      open(h, FIFO, Rights.BOTH)
      write(h, 0, 3000)
    },
    call: (h) => read(h, 0, 100),
  },
  flock: { prepare: opened, call: (h) => flock(h, 0, Flock.EXCLUSIVE) },
  "flock that waits": {
    prepare: (h) => going(h, () => flock(h, 0, Flock.EXCLUSIVE), opened(h)),
    call: (h) => waits(() => flock(h, 0, Flock.SHARED)),
  },
  "flock that lets others in": {
    prepare: (h) => {
      const other = opened(h)
      flock(h, 0, Flock.EXCLUSIVE)
      going(h, () => waits(() => flock(h, 0, Flock.SHARED)), other)
    },
    call: (h) => flock(h, 0, Flock.SHARED),
    wakes: true,
  },
  "flock that gives up the old lock and gets no other": {
    prepare: (h) => {
      going(h, () => flock(h, 0, Flock.SHARED), opened(h))
      flock(h, 0, Flock.SHARED)
    },
    call: (h) => flock(h, 0, Flock.EXCLUSIVE | Flock.NONBLOCK),
  },
  "lock some bytes": {
    prepare: opened,
    call: (h) => lock(h, 0, Command.SET, LockMode.WRITE, [10, 20]),
  },
  "unlock the middle of some bytes": {
    prepare: (h) => {
      const other = opened(h)
      lock(h, 0, Command.SET, LockMode.WRITE, [0, 100])
      waitsForAll(h, other)
    },
    call: (h) => lock(h, 0, Command.SET, LockMode.NONE, [30, 40]),
    wakes: true,
  },
  "lock bytes beside and over others": {
    prepare: (h) => {
      const other = opened(h)
      for (const start of [0, 20]) lock(h, 0, Command.SET, LockMode.READ, [start, 10])
      lock(h, 0, Command.SET, LockMode.WRITE, [40, 10])
      waitsForAll(h, other)
    },
    call: (h) => lock(h, 0, Command.SET, LockMode.READ, [10, 35]),
    wakes: true,
  },
  "wait for bytes of another process": {
    prepare: (h) => going(h, () => lock(h, 0, Command.SET, LockMode.WRITE, [5, 1]), opened(h)),
    call: (h) => waits(() => lock(h, 0, Command.SET_WAIT, LockMode.READ, [0, 0])),
    several: true,
  },
  "a handler ends a wait for bytes": {
    prepare: (h) => {
      going(h, () => lock(h, 0, Command.SET, LockMode.WRITE, [5, 1]), opened(h))
      interrupted(h)
    },
    call: (h) => {
      handles(h, Signal.INT)
      const errno = lock(h, 0, Command.SET_WAIT, LockMode.READ, [0, 0])
      if (errno !== EINTR) throw new Error(`the wait ended with ${errno}`)
    },
    several: true,
  },
  "close a descriptor of a file with locks": {
    prepare: (h) => {
      const other = opened(h)
      for (const command of [Command.SET, Command.SET_FILE])
        lock(h, 0, command, LockMode.READ, [0, 10])
      lock(h, 0, Command.SET, LockMode.READ, [20, 10])
      h.world.five.dup(0, 9, 0)
      waitsForAll(h, other)
    },
    call: (h) => h.world.five.close(9),
    wakes: true,
  },
  "close the last descriptor of a file with locks": {
    prepare: (h) => {
      const other = opened(h)
      flock(h, 0, Flock.EXCLUSIVE)
      lock(h, 0, Command.SET, LockMode.READ, [0, 10])
      going(h, () => waits(() => flock(h, 0, Flock.EXCLUSIVE)), other)
    },
    call: (h) => h.world.five.close(0),
    wakes: true,
  },
  "dup over the last descriptor of a file with locks": {
    prepare: (h) => {
      const other = opened(h)
      open(h, LOCKED, Rights.READ)
      flock(h, 0, Flock.EXCLUSIVE)
      lock(h, 1, Command.SET, LockMode.READ, [0, 10])
      going(h, () => waits(() => flock(h, 0, Flock.EXCLUSIVE)), other)
    },
    call: (h) => h.world.five.dup(1, 0, DupFlag.EXACT),
    wakes: true,
  },
  "write into a pipe that grows for somebody who waits": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 4000)
      const giveBack = takeBlocks(h)
      going(h, () => waits(() => write(h, 1, 500)), child(h))
      giveBack()
    },
    call: (h) => write(h, 1, 1000),
    wakes: true,
  },
  "write that takes the block of an empty pipe": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 5000)
      read(h, 0, 5000)
      pipe(h)
      takeBlocks(h)
    },
    call: (h) => write(h, 3, 5000),
  },
  "read that makes room for somebody who waits": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
      going(h, () => waits(() => write(h, 1, 100)), child(h))
    },
    call: (h) => read(h, 0, 5000),
    wakes: true,
  },
  "read of several steps in a thread": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 16_384)
      thread(h, true)
    },
    call: (h) => read(h, 0, 16_384),
    several: true,
  },
  "read a file": { prepare: (h) => void h.open("/etc/passwd"), call: (h) => read(h, 0, 5000) },
  "read a hole": {
    prepare: (h) => {
      const fd = h.open("/open/a", { write: true })
      h.world.calls.truncate(h.task, fd, 9000)
    },
    call: (h) => read(h, 0, 9000),
    several: true,
  },
  "read a file that another process has too": {
    prepare: (h) => {
      h.open("/etc/passwd")
      child(h)
    },
    call: (h) => read(h, 0, 5000),
  },
  "read a part": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
    },
    call: (h) => read(h, 0, 100),
  },
  "read everything": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
    },
    call: (h) => read(h, 0, 5000),
  },
  "read everything of a large ring": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 60_000)
    },
    call: (h) => read(h, 0, 5000, 60_000),
    several: true,
  },
  "read over the end of the ring": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
      read(h, 0, 2000)
      write(h, 1, 3000)
    },
    call: (h) => read(h, 0, 4096),
    several: true,
  },
  "read at the end": {
    prepare: (h) => {
      pipe(h)
      h.world.five.close(1)
    },
    call: (h) => read(h, 0, 100),
    quiet: true,
  },
  "wait for one that has ended": {
    prepare: (h) => h.world.kernel.end(child(h).slot, 3 << 8),
    call: (h) => wait(h),
  },
  "wait, and let it be": {
    prepare: (h) => h.world.kernel.end(child(h).slot, 3 << 8),
    call: (h) => wait(h, WaitOption.EXITED, WaitOption.NOWAIT),
    quiet: true,
  },
  "wait for one that has stopped": {
    prepare: (h) => void h.world.kernel.kill(child(h).pid, Signal.STOP),
    call: (h) => wait(h, WaitOption.STOPPED),
  },
  "wait in vain": { prepare: (h) => void child(h), call: (h) => wait(h), quiet: true },
}

/** The end of the calling process, which is alone in the lost Worker. Its parent, its children and everybody else live in the other one. */
interface End {
  prepare?(h: Hand): void
  /** Which thread leaves, or the process itself. */
  readonly slot?: (h: Hand) => number
  readonly status?: number
}
const STATUS = 5 << 8
/** Of a child that has `signal` still to take, in a group of its own. */
function grandchild(h: Hand, signal: Signal, hasThreads = false): number {
  const { kernel } = h.world
  const parent = child(h)
  kernel.setpgid(h.task.slot, parent.slot, parent.pid)
  kernel.dispose(parent.slot, Signal.CHLD, Disposition.Handle, false)
  kernel.setProc(parent.slot, P.Blocked, -1)
  kernel.kill(parent.pid, signal)
  kernel.setProc(parent.slot, P.Blocked, 0)
  let slot: number = NONE
  going(h, () => (slot = child(h, WORKER).slot), parent)
  if (hasThreads) going(h, () => thread(h, true), parent)
  return slot
}
/** Another thread of this process has started a program, and has left. The first one has still to leave. */
function goesOn(h: Hand, task: Task): void {
  const { kernel } = h.world
  let left: number = NONE
  going(h, () => (left = thread(h, true)), task)
  const job = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
  kernel.replace(left, job)
  kernel.end(left, 0)
}
const ends: Readonly<Record<string, End>> = {
  exit: {},
  "exit of the last that has a pipe": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
      pipe(h)
      write(h, 3, 60_000)
    },
  },
  "exit with open files": {
    prepare: (h) => {
      h.open("/etc")
      h.open("/open/a")
      h.unlink("/open/a")
      h.open("/home/u/file")
      h.world.five.dup(2, 9, 0)
    },
  },
  "exit with pipes": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
      pipe(h)
      write(h, 3, 60_000)
      child(h)
      h.world.five.close(0)
      h.world.five.close(3)
    },
  },
  "exit with FIFOs": {
    prepare: (h) => {
      makeFifo(h.world)
      makeFifo(h.world, "/open/other")
      const reader = child(h)
      going(h, () => waits(() => open(h, FIFO, Rights.READ)), reader)
      open(h, FIFO, Rights.WRITE)
      going(h, () => waits(() => read(h, 0, 100)), reader)
      open(h, "/open/other", Rights.BOTH)
      write(h, 1, 5000)
    },
  },
  "exit while an open of a FIFO waits": {
    prepare: (h) => {
      makeFifo(h.world)
      waits(() => open(h, FIFO, Rights.WRITE))
    },
  },
  "exit with locks": {
    prepare: (h) => {
      const other = opened(h)
      flock(h, 0, Flock.EXCLUSIVE)
      for (const start of [0, 20]) lock(h, 0, Command.SET, LockMode.READ, [start, 10])
      open(h, "/open/b", Rights.BOTH)
      lock(h, 1, Command.SET_FILE, LockMode.WRITE, [0, 0])
      waitsForAll(h, other)
    },
  },
  "exit with a lock that a child has too": {
    prepare: (h) => {
      open(h, LOCKED, Rights.BOTH)
      flock(h, 0, Flock.EXCLUSIVE)
      lock(h, 0, Command.SET, LockMode.READ, [0, 10])
      child(h)
    },
  },
  "exit while it waits for bytes": {
    prepare: (h) => {
      going(h, () => lock(h, 0, Command.SET, LockMode.WRITE, [5, 1]), opened(h))
      waits(() => lock(h, 0, Command.SET_WAIT, LockMode.READ, [0, 0]))
    },
  },
  "exit with children": {
    prepare: (h) => {
      const [one, two] = [child(h), child(h)]
      child(h)
      h.world.kernel.end(one.slot, 0)
      h.world.kernel.kill(two.pid, Signal.STOP)
    },
  },
  "exit of the last that holds a group": {
    prepare: (h) => {
      const { kernel } = h.world
      const [one, two] = [child(h), child(h)]
      kernel.setpgid(h.task.slot, one.slot, one.pid)
      kernel.setpgid(h.task.slot, two.slot, one.pid)
      kernel.kill(two.pid, Signal.STOP)
    },
  },
  "exit whose parent does not ask": {
    prepare: (h) => void h.world.kernel.dispose(0, Signal.CHLD, Disposition.Ignore, false),
  },
  "exit whose parent is told": {
    prepare: (h) => void h.world.kernel.dispose(0, Signal.CHLD, Disposition.Handle, false),
  },
  // Its parent handles SIGCHLD, and has just let in what was held back. It hasn't looked yet.
  "exit whose parent is stopped by it": {
    prepare: (h) => {
      LAST.at = grandchild(h, Signal.TSTP)
    },
    slot: () => LAST.at,
  },
  "exit whose parent is ended by it": {
    prepare: (h) => {
      LAST.at = grandchild(h, Signal.INT)
    },
    slot: () => LAST.at,
  },
  "exit whose parent with threads is ended by it": {
    prepare: (h) => {
      LAST.at = grandchild(h, Signal.INT, true)
    },
    slot: () => LAST.at,
  },
  "exit whose parent goes on with a program that is told later": {
    prepare: (h) => {
      const parent = child(h)
      going(h, () => (LAST.at = child(h, WORKER).slot), parent)
      h.world.kernel.setProc(parent.slot, P.Blocked, 1 << Signal.CHLD)
      goesOn(h, parent)
    },
    slot: () => LAST.at,
  },
  "exit with all that a program needs that never starts": {
    prepare: (h) => {
      const { kernel } = h.world
      const { slot } = h.task
      kernel.addMemory(slot, 100)
      if (kernel.reserve(slot, 3 * BLOCK_BYTES) === NONE) throw new Error("no blocks")
      const program = kernel.file(slot, h.open("/etc/passwd"))
      kernel.setProc(slot, P.Program, program + 1)
      kernel.setProc(slot, P.Fds, 0)
    },
  },
  "exit of the first process": {
    prepare: (h) => {
      child(h)
      h.world.kernel.setProc(0, P.Worker, WORKER)
    },
    slot: () => 0,
  },
  "exit of the first process while another goes on with a program": {
    prepare: (h) => {
      goesOn(h, child(h))
      h.world.kernel.setProc(0, P.Worker, WORKER)
    },
    slot: () => 0,
  },
  "exit after the first process": { prepare: (h) => void h.world.kernel.end(0, 0) },
  "end of a thread that waits": {
    prepare: (h) => {
      LAST.at = thread(h, true)
      h.world.kernel.waitAt(LAST.at, 64, () => true, false)
    },
    slot: () => LAST.at,
    status: THREAD_OVER,
  },
  "exit with threads": {
    prepare: (h) => {
      thread(h, true)
      thread(h, false)
    },
  },
  "end of the last thread": {
    prepare: (h) => {
      const at = thread(h, true)
      h.world.kernel.end(h.task.slot, THREAD_OVER)
      LAST.at = at
    },
    slot: () => LAST.at,
  },
  "end of a thread": {
    prepare: (h) => {
      LAST.at = thread(h, true)
    },
    slot: () => LAST.at,
    status: THREAD_OVER,
  },
  "end of the first thread": { prepare: (h) => void thread(h, true), status: THREAD_OVER },
}

/** The names of all cases. `packages/waffle/tests/kernel/core/listed.ts` compares them with what the module offers. */
export const STOPPED: readonly string[] = Object.keys(single).concat(Object.keys(ends))

/** Neither how often somebody was woken counts, nor what is noted about the lost Worker. Of a wait that has moved away, nobody asks the row. */
function comparable(live: Tables): Tables {
  const copy = copyOf(live)
  const { kernel: words, at } = copy
  for (let slot = 0; slot < at.processes; slot++) words[PROC_BASE + slot * P.WORDS + P.Wake] = 0
  for (const worker of [WORKER, OTHER])
    for (const field of [W.Wake, W.Woken, W.Woken + 1])
      words[WORKER_BASE + worker * W.WORDS + field] = 0
  for (const word of [G.OverWake, G.Demand, G.LocksRecovered, G.UpdatesUndone, G.WordsUndone])
    words[word] = 0
  return copy
}
/** What `recover` makes of a stop at any step is what it makes of the tables before the call, or after it. */
async function tryEnd(
  name: string,
  { prepare, slot = (h) => h.task.slot, status = STATUS }: End,
): Promise<{ steps: number; bad: string[]; each: string }> {
  clock.now = 1_700_000_000_000
  const hand = new Hand(false)
  const {
    kernel,
    kernel: { memory },
    at,
    tasks,
  } = hand.world
  kernel.beFirst(0)
  for (const { slot } of tasks) kernel.setProc(slot, P.Worker, OTHER)
  const me = child(hand, WORKER)
  tasks.push(me)
  hand.world.seat.proc = me
  prepare?.(hand)
  const leaving = slot(hand)
  if (leaving === NONE) throw new Error(`${name}: nobody is there to leave`)
  const live = tablesOf(hand.world)
  const before = copyOf(live)
  const judge = newWorker(memory, at, OTHER, tasks)
  let left = Infinity
  const relics: Tables[] = []
  const step = (): void => {
    if (left-- > 0) return
    if (relics.length === 0) relics.push(copyOf(live))
    throw new Stopped()
  }
  const run = (steps: number): boolean => {
    restore(live, before)
    left = Infinity
    relics.length = 0
    const doomed = newWorker(memory, at, WORKER, tasks, step)
    left = steps
    try {
      doomed.kernel.end(leaving, status)
      return false
    } catch (error) {
      const [relic] = relics
      if (!(error instanceof Stopped) || !relic) throw error
      live.kernel.set(relic.kernel)
      live.store.set(relic.store)
      return true
    }
  }
  const lost = async (): Promise<Tables> => {
    await judge.kernel.recover(WORKER)
    // Once the first process has ended, the page ends whoever hasn't been told, again and again. From the second time on nothing changes.
    const times = live.kernel[G.Over] === 0 ? 0 : 2
    for (let time = 0; time < times; time++) judge.kernel.update(() => endEverybody(judge.kernel))
    return comparable(live)
  }
  restore(live, before)
  const old = await lost()
  const bad: string[] = []
  if (run(Infinity)) bad.push(`${name}: stopped too early`)
  const done = await lost()
  const count = { old: 0, done: 0 }
  let steps = 0
  for (; bad.length === 0 && run(steps); steps++) {
    const now = await lost()
    const say = (text: string): void => void bad.push(`${name}, stopped at step ${steps}: ${text}`)
    for (const text of broken(judge).concat(auditAdded(judge.kernel))) say(text)
    const [notOld, notDone] = [differences(now, old, true), differences(now, done, true)]
    if (notOld.length === 0) count.old++
    if (notDone.length === 0) count.done++
    if (notOld.length > 0 && notDone.length > 0)
      for (const text of notOld.concat("or", notDone)) say(text)
    if (kernel.proc(me.slot, P.State) === ProcState.Running) say("it still runs")
  }
  return {
    steps,
    bad,
    each: `${steps} steps, ${count.old} as if it had been killed, ${count.done} as if it had ended before`,
  }
}

/** TypeScript keeps the open file of a thread's call in a change of its own, before the one that puts the thread on the list. */
const KEEPS_FIRST = [
  "write in a thread that has to wait",
  "read in a thread that has to wait",
  "read of a timer that has to wait",
]

/** Every `of`-th case, or the one that is named. */
export async function stopped(share: number, of: number, only = ""): Promise<PartResult> {
  let total = 0
  const said: string[] = []
  const bad: string[] = []
  const isMine = (name: string, i: number): boolean => (only ? name === only : i % of === share)
  const isInRust = new Hand(false).world.kernel.core !== undefined
  for (const name of Object.keys(single).filter(isMine)) {
    const stop = single[name]!
    const several = stop.several ?? (!isInRust && KEEPS_FIRST.includes(name))
    for (const durable of [false, true]) {
      const tried = tryAll(name, { ...stop, several }, durable, ({ kernel }) =>
        epollsOf(kernel).audit().concat(auditAdded(kernel)),
      )
      said.push(
        `${name}${durable ? " (on disk)" : ""}: ${tried.steps} steps, ${tried.old} old, ${tried.done} done`,
      )
      total += tried.steps
      bad.push(...tried.bad)
    }
  }
  for (const name of Object.keys(ends).filter(isMine)) {
    const tried = await tryEnd(name, ends[name]!)
    said.push(`${name}: ${tried.each}`)
    total += tried.steps
    bad.push(...tried.bad)
  }
  return { text: `stopped ${total} times\n${said.join("\n")}`, bad }
}
