/**
 * A Worker that ends in the middle of `fork`, `exit`, `wait`, `pipe`, `read` or `write`, tried at every step. Another Worker
 * then undoes or finishes the change, and ends the programs of the lost one. The same is asked of both versions of the core.
 */
import { Open, WaitOption } from "../../../kernel/abi/wire.ts"
import { endEverybody } from "../../../kernel/core-ts/combined/kernel/first.ts"
import { LAST_PID } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { DiskState } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Ctl } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { repair, type Stop, tryAll } from "../../../../../lab/combined/core/stops.ts"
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
  putBack,
  restore,
  type Tables,
  tablesOf,
  WORKER,
} from "../world.ts"
import { toRead, toWrite } from "./polling.ts"
import { eventStops, followed, watchAll } from "./event-stops.ts"
import { eventsOf } from "./eventful.ts"
import { SOCKET_ENDS, SOCKET_STOPS, SOCKETS_KEEP_FIRST } from "./stopped-sockets.ts"
import { joinApp, pipe, poll, read, wait, waits, write } from "./programs.ts"
import { Timing } from "./timers.ts"
import { watchStops } from "./watch-stops.ts"
import { Watching } from "./watching.ts"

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

/** The thread that a case has made. */
const LAST = { at: NONE }
/** What is made in one step. */
const single: Readonly<Record<string, Stop>> = {
  ...SOCKET_STOPS,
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
  "fork in an app": { prepare: (h) => joinApp(h), call: (h) => h.world.kernel.fork(h.task.slot) },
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
      eventsOf(h.world)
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
      eventsOf(h.world)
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
      eventsOf(h.world)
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
      eventsOf(h.world)
      waits(() => read(h, 0, TIMER_BYTES))
    },
  },
  "poll that finds something": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 100)
    },
    call: (h) => poll(h, toRead(0), toWrite(1)),
    quiet: true,
  },
  "poll that has to wait for each kind of file": {
    prepare: (h) => {
      pipe(h)
      pipe(h)
      write(h, 3, BLOCK_BYTES)
      const { events, signals } = eventsOf(h.world)
      const { slot } = h.task
      events.create(slot, 0, false, false, false)
      signals.create(slot, 1 << Signal.INT, false, false)
      const [timing, watching] = [new Timing(h), new Watching(h)]
      timing.set(timing.create(), LONG_MS)
      watching.control(watching.create(), Ctl.ADD, 0)
    },
    call: (h) => {
      eventsOf(h.world)
      // An `eventfd`, a `signalfd`, a `timerfd` and an epoll.
      const others = [4, 5, 6, 7].map(toRead)
      waits(() => poll(h, toRead(0), toWrite(3), ...others))
    },
  },
  "poll of a timer that is due": {
    prepare: (h) => {
      const [timing, watching] = [new Timing(h), new Watching(h)]
      const timer = timing.create()
      going(h, () => waits(() => read(h, timer, TIMER_BYTES)), child(h))
      watching.control(watching.create(), Ctl.ADD, timer)
      timing.set(timer, -1, LONG_MS)
    },
    call: (h) => {
      eventsOf(h.world)
      poll(h, toRead(0))
    },
    wakes: true,
  },
  "poll of an epoll that watches a signal": {
    prepare: (h) => {
      const { slot, pid } = h.task
      const { kernel } = h.world
      const fd = eventsOf(h.world).signals.create(slot, 1 << Signal.INT, false, false)
      const watching = new Watching(h)
      watching.control(watching.create(), Ctl.ADD, fd)
      kernel.changeMask(slot, 0, 1 << Signal.INT)
      kernel.kill(pid, Signal.INT)
    },
    call: (h) => {
      eventsOf(h.world)
      poll(h, toRead(1))
    },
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
  ...eventStops,
  ...watchStops,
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
  ...SOCKET_ENDS,
  exit: {},
  "exit of the last that has a pipe": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
      pipe(h)
      write(h, 3, 60_000)
    },
  },
  "exit of one that descriptors stand for": {
    prepare: (h) => {
      LAST.at = followed(h)
    },
    slot: () => LAST.at,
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
  "exit with watched files": { prepare: (h) => void watchAll(h, 1) },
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
  "exit of the last of an app": { prepare: (h) => joinApp(h) },
  "exit while others of its app go on": {
    prepare: (h) => {
      joinApp(h)
      child(h)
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
  "exit whose parent is told to stop by it, and still runs": {
    prepare: (h) => {
      const { kernel } = h.world
      LAST.at = grandchild(h, Signal.TSTP)
      kernel.setRunning(kernel.proc(LAST.at, P.Parent), true)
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
  "end of the last thread that runs in a program that has to stop": {
    prepare: (h) => {
      const { kernel } = h.world
      LAST.at = thread(h, true)
      kernel.setRunning(LAST.at, true)
      kernel.kill(h.task.pid, Signal.STOP)
    },
    slot: () => LAST.at,
    status: THREAD_OVER,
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
  eventsOf(judge)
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
    eventsOf(doomed)
    left = steps
    try {
      doomed.kernel.end(leaving, status)
      return false
    } catch (error) {
      const [relic] = relics
      if (!(error instanceof Stopped) || !relic) throw error
      putBack(live, relic)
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
    for (const text of broken(judge)) say(text)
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
  "read an eventfd in a thread that has to wait",
  "read what has changed in a thread that has to wait",
].concat(SOCKETS_KEEP_FIRST)
/** Whoever watches a file hears of a read in a change of its own. */
const TELLS_APART = ["read a file that is watched", "tell of a change in the next block"]
/** An event that TypeScript has told is a change of its own. */
const TELLS_ONE_BY_ONE = [
  "epoll tells of all kinds of files",
  "epoll tells of changes",
  "epoll tells once",
  "epoll that has to wait",
]
const IN_TWO_CHANGES = new Set(KEEPS_FIRST.concat(TELLS_APART, TELLS_ONE_BY_ONE))

/** What the kernel does after a Worker that is lost, and has no name for outside of it. */
interface Finishing {
  finishClosed(): void
}
/** After the undo comes what a Worker does whose neighbour is lost: it closes the files that were closed halfway. */
const undo = repair.with
repair.with = (judge) => {
  undo(judge)
  eventsOf(judge)
  const { kernel } = judge
  kernel.update(() => (kernel as unknown as Finishing).finishClosed())
}

/** Every `of`-th case, or the one that is named. */
export async function stopped(share: number, of: number, only = ""): Promise<PartResult> {
  let total = 0
  const said: string[] = []
  const bad: string[] = []
  if (only && !STOPPED.includes(only)) throw new Error(`no case is called "${only}"`)
  const isMine = (name: string, i: number): boolean => (only ? name === only : i % of === share)
  const isInRust = new Hand(false).world.kernel.core !== undefined
  for (const name of Object.keys(single).filter(isMine)) {
    const stop = single[name]!
    const several = stop.several ?? (!isInRust && IN_TWO_CHANGES.has(name))
    for (const durable of [false, true]) {
      const tried = tryAll(name, { ...stop, several }, durable, (world) =>
        eventsOf(world).epolls.audit().concat(eventsOf(world).files.audit()),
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
