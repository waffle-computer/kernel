/** What a Worker asks the kernel for when it hands over a process or a thread, takes one, or begins another program. */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import { FOREIGN } from "../../../kernel/late/vouched.ts"
import {
  asleepAt,
  BLOCK_BYTES,
  G,
  Job,
  M,
  MAX_MEMORIES,
  MAX_THREADS,
  MEMORY_BASE,
  MemoryState,
  NONE,
  P,
  QUEUE_BASE,
  THREAD_OVER,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../../kernel/tables/layout.ts"
import {
  type JobRequest,
  MaskChange,
  type MemoryNeeds,
  type MemoryRoom,
} from "../../../kernel/tables/process.ts"
import { keepProgram, newWorker, OTHER, runsFile, WORKER, type World } from "../world.ts"
import {
  as,
  type Cases,
  change,
  joined,
  childOf,
  coreOf,
  fillProcessRows,
  isOwn,
  mask,
  neverWaits,
  open,
  pipe,
  somebodyLocks,
  thread,
} from "./case.ts"
import { completed } from "../host-reply.ts"
import type { Program } from "./program.ts"
import {
  ALL_ROOM,
  giveMemory,
  tryGiveMemory,
  GROWTH_LIMITS,
  needs,
  countMemories,
  countPages,
  memoryCalls,
} from "../given-memory.ts"

const NEXT = { path: "/bin/next", args: new TextEncoder().encode("next\0now\0"), name: "next" }
const [PROGRAM, SECOND_PROGRAM] = [0, 77] as const
const SOME_PAGES = 100
/** Both halves of the number say something, and the upper one has all of its bits. */
const VERSION = 0xf234_5678_9abc_def0n
/** An hour in the units of 0.01 ms in which the kernel counts. A word of 32 bits has room for 12 of them. */
const HOUR = 360_000_000
/** What `P.LongTimes` says of the three times that others change. */
const OTHER_TIMES = 0x03_02_01_00
/** Longer than any computer needs between two calls. */
const A_MINUTE_MS = 60_000
const job = (kind: Job, more: Partial<JobRequest> = {}): JobRequest => ({
  kind,
  module: PROGRAM,
  block: 0,
  value: 0,
  bytes: 0,
  arena: 0,
  from: 0,
  ...more,
})
const START = job(Job.Exec)
/** A Worker hears of a shared memory from the one that made it. Until then it gets nobody who runs in it. */
function learns({ kernel }: Pick<World, "kernel">, memory: number): void {
  const { worker, words } = kernel
  change(kernel, "learn of the memory", (core) => core.learnMemory(memory))
  const known = MEMORY_BASE + memory * M.WORDS + M.Known + (worker >>> 5)
  if ((words[known]! & (1 << (worker & 31))) === 0)
    throw new Error(`Worker ${worker} does not know memory ${memory}`)
}

/** The other Worker has nothing to do, and can do jobs of these kinds. */
function comes(p: Program, ...kinds: readonly Job[]): World {
  const { kernel, at, tasks } = p.world
  const other = newWorker(kernel.memory, at, OTHER, tasks)
  other.jobs.begin()
  for (const kind of kinds) other.jobs.addModule(PROGRAM, kind)
  return other
}
/** Its next program is a file, and is open for it already. */
function keepsProgram(p: Program): void {
  if (keepProgram(p.world, p.task.slot) !== 0) throw new Error("no program")
}
/** This Worker has begun, and can do such jobs. */
function begins(p: Program, ...kinds: readonly Job[]): void {
  p.world.jobs.begin()
  for (const kind of kinds) p.world.jobs.addModule(PROGRAM, kind)
}
const send = (p: Program, request: JobRequest, queue = true): boolean =>
  p.world.jobs.dispatchJob(p.task.slot, request, queue)
/** Blocks for the caller. Answers the job that has its data there. */
function withData(p: Program, bytes: number, kind = Job.Exec): JobRequest {
  const block = p.world.jobs.reserve(p.task.slot, bytes)
  return job(kind, { block, bytes })
}
/** Children that wait for a Worker, each for `more` milliseconds longer than the one before. */
function queue(p: Program, count: number, more: number, request = START): void {
  for (let i = 0; i < count; i++) {
    const child = childOf(p)
    as(p, child, () => {
      if (!send(p, request)) throw new Error("the child did not get a job")
    })
    p.world.words[QUEUE_BASE + child.slot]! -= i * more
  }
}
const JOBS: Cases = {
  "give a process to a Worker that has nothing to do": {
    prepare: (p) => comes(p, Job.Exec),
    call: (p) => send(p, START, false),
  },
  "give a process to nobody": {
    prepare: (p) => comes(p, Job.Resume),
    call: (p) => send(p, START, false),
  },
  "put a process into the queue": {
    prepare: (p) => comes(p, Job.Resume),
    call: (p) => send(p, START),
  },
  "give away a process with data in several blocks": {
    prepare: (p) => comes(p, Job.Resume),
    call: (p) => send(p, withData(p, 3 * BLOCK_BYTES - 1, Job.Resume)),
  },
  "give away a process that needs a copy of any function": {
    prepare: (p) => comes(p, Job.Resume, Job.Exec),
    call: (p) => send(p, job(Job.ResumeWhole, { value: -7, arena: 9, from: 65_536 })),
  },
  "give away a process to somebody who has its memory": {
    prepare: (p) => {
      const other = comes(p, Job.Resume)
      learns(other, giveMemory(p.kernel, p.task.slot, SOME_PAGES))
    },
    call: (p) => send(p, job(Job.Resume)),
  },
  "give away a process whose memory nobody else has": {
    prepare: (p) => {
      comes(p, Job.Resume)
      giveMemory(p.kernel, p.task.slot, SOME_PAGES)
    },
    call: (p) => send(p, job(Job.Resume)),
  },
  "give away a process whose program is a file": {
    prepare: (p) => {
      comes(p)
      keepsProgram(p)
    },
    call: (p) => send(p, job(Job.Exec, { module: NONE })),
  },
  "give away a process whose program was a file, for one that is not": {
    prepare: (p) => {
      comes(p, Job.Exec)
      runsFile(p.world, p.task.slot)
    },
    call: (p) => send(p, START),
  },
  "give away a process whose program was a file, for the next one that is a file too": {
    prepare: (p) => {
      runsFile(p.world, p.task.slot)
      keepsProgram(p)
    },
    call: (p) => send(p, job(Job.Exec, { module: NONE })),
  },
  "give a copy of a process whose program is a file to somebody else": {
    prepare: (p) => runsFile(p.world, p.task.slot),
    call: (p) => send(p, job(Job.Resume)),
  },
  "give a process whose program was a file to a certain Worker": {
    prepare: (p) => runsFile(p.world, p.task.slot),
    call: (p) => p.world.jobs.giveJob(p.task.slot, OTHER, START),
  },
  "give a process to a certain Worker": {
    call: (p) => p.world.jobs.giveJob(p.task.slot, OTHER, START),
  },
  "learn programs": {
    call: (p) => {
      for (const kind of [Job.Exec, Job.Resume, Job.ResumeWhole])
        p.world.jobs.addModule(SECOND_PROGRAM, kind)
      p.world.jobs.addModule(PROGRAM, Job.Thread)
    },
  },
  "take a process that was given to this Worker": {
    prepare: (p) => p.world.jobs.giveJob(childOf(p).slot, WORKER, START),
    call: (p) => [p.world.jobs.nextJob(false), p.world.jobs.nextJob(true)].join(),
  },
  "take the process that has waited longest": {
    prepare: (p) => {
      begins(p, Job.Exec)
      queue(p, 3, A_MINUTE_MS)
    },
    call: (p) => [p.world.jobs.nextJob(), p.world.jobs.nextJob()].join(),
  },
  "take the first of two that have waited equally long": {
    prepare: (p) => {
      begins(p, Job.Exec)
      queue(p, 2, 0)
    },
    call: (p) => p.world.jobs.nextJob(),
  },
  "take one that waits since a time to come": {
    prepare: (p) => {
      begins(p, Job.Exec)
      queue(p, 2, -(2 ** 31) + 1)
    },
    call: (p) => p.world.jobs.nextJob(),
  },
  "take nothing from the queue": {
    prepare: (p) => {
      begins(p, Job.Exec)
      queue(p, 1, 0)
    },
    call: (p) => p.world.jobs.nextJob(false),
  },
  "take nothing that this Worker does not know": {
    prepare: (p) => {
      begins(p, Job.Exec)
      queue(p, 1, 0, job(Job.Resume))
    },
    call: (p) => p.world.jobs.nextJob(),
  },
  "take nothing before the Worker has begun": {
    prepare: (p) => {
      p.world.jobs.addModule(PROGRAM, Job.Exec)
      queue(p, 1, 0)
    },
    call: (p) => p.world.jobs.nextJob(),
  },
  "take one as a Worker that is busy": {
    prepare: (p) => {
      begins(p, Job.Exec)
      p.world.jobs.setIdle(false)
      queue(p, 1, 0)
    },
    call: (p) => p.world.jobs.nextJob(),
  },
  "finish a job": {
    prepare: (p) => p.world.jobs.giveJob(p.task.slot, WORKER, withData(p, 2 * BLOCK_BYTES)),
    call: (p) => p.world.jobs.finishJob(p.task.slot),
  },
  "reserve blocks": { call: (p) => p.world.jobs.tryReserve(p.task.slot, 2 * BLOCK_BYTES + 1) },
  "reserve blocks behind each other": {
    prepare: (p) => {
      const firsts = [1, 1, 3, 1].map((blocks) =>
        p.world.jobs.reserve(p.task.slot, blocks * BLOCK_BYTES),
      )
      p.world.jobs.releaseBlocks(firsts[0]!, BLOCK_BYTES)
      p.world.jobs.releaseBlocks(firsts[2]!, 3 * BLOCK_BYTES)
    },
    call: (p) => p.world.jobs.tryReserve(p.task.slot, 2 * BLOCK_BYTES),
  },
  "reserve blocks that empty pipes have": {
    prepare: (p) => {
      pipe(p)
      neverWaits(p, 1)
      p.write(1, 60_000)
      p.read(0, 60_000)
      takeBlocks(p)
    },
    call: (p) => p.world.jobs.tryReserve(p.task.slot, 1),
  },
  "reserve more blocks than there are": {
    prepare: takeBlocks,
    call: (p) => p.world.jobs.tryReserve(p.task.slot, 1),
  },
  "reserve blocks that are kept for the page": {
    prepare: (p) => {
      takeBlocks(p)
      p.setProcessWord(p.task.slot, P.IsPage, 1)
    },
    call: (p) => p.world.jobs.tryReserve(p.task.slot, 1),
  },
  "reserve blocks for the first program of the page": {
    prepare: (p) => {
      takeBlocks(p)
      p.setProcessWord(p.task.slot, P.IsPage, 1)
      childOf(p)
    },
    call: (p) => p.world.jobs.tryReserve(p.children[0]!.slot, 1),
  },
  "give blocks back": {
    prepare: (p) => p.world.jobs.reserve(p.task.slot, 2 * BLOCK_BYTES),
    call: (p) => p.world.jobs.releaseBlocks(0, 2 * BLOCK_BYTES),
  },
}
/** All that programs may have. */
function takeBlocks(p: Program): void {
  const reserved = new Set<number>()
  for (;;) {
    const first = p.world.jobs.tryReserve(p.task.slot, BLOCK_BYTES)
    if (first === NONE) return
    if (reserved.has(first)) throw new Error(`block ${first} was given out twice`)
    reserved.add(first)
  }
}

/** The caller has another thread, which runs here. */
const second = (p: Program): Task => makeTask(thread(p), p.task.pid, p.task.slot)
const THREADS: Cases = {
  "how long a program has run": {
    prepare: (p) => {
      p.kernel.ran(p.task.slot, 20 * HOUR + 2)
      p.kernel.ran(second(p).slot, 30 * HOUR + 3)
      const third = thread(p)
      p.kernel.ran(third, 4 * HOUR + 4)
      p.end(third, THREAD_OVER)
    },
    call: (p) =>
      [p.task.slot, p.kernel.threadOf(p.task.slot, 2)]
        .flatMap((slot) => [false, true].map((all) => coreOf(p.kernel).runTime(slot, all)))
        .join(),
  },
  "another thread": {
    call: (p) => p.world.programs.spawnThread(p.task.slot, SECOND_PROGRAM, 1234),
  },
  "another thread of a program that is a file": {
    prepare: (p) => runsFile(p.world, p.task.slot),
    call: (p) => p.world.programs.spawnThread(p.task.slot, FOREIGN, 1234, VERSION),
  },
  "another thread for a Worker that has nothing to do": {
    prepare: (p) => {
      const other = comes(p, Job.Thread)
      learns(other, giveMemory(p.kernel, p.task.slot, SOME_PAGES))
    },
    call: (p) => p.world.programs.spawnThread(p.task.slot, PROGRAM, 0),
  },
  "another thread, made by the second": {
    prepare: (p) => {
      const { slot } = second(p)
      as(p, makeTask(slot, p.task.pid, p.task.slot), () =>
        mask(p, MaskChange.Block, Signal.INT, Signal.TERM),
      )
    },
    call: (p) => p.world.programs.spawnThread(p.kernel.threadOf(p.task.slot, 2), PROGRAM, 0),
  },
  "a thread for a process that holds back a signal": {
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.INT)
      p.signalProcess(p.task.pid, Signal.INT)
    },
    call: (p) => p.world.programs.spawnThread(p.task.slot, PROGRAM, 0),
  },
  "a thread for a process that has to end": {
    prepare: (p) => p.signalProcess(p.task.pid, Signal.TERM),
    call: (p) => p.world.programs.spawnThread(p.task.slot, PROGRAM, 0),
  },
  "one thread too many": {
    prepare: (p) => {
      while (p.kernel.proc(p.task.slot, P.Threads) < MAX_THREADS) thread(p, false)
    },
    call: (p) => p.world.programs.spawnThread(p.task.slot, PROGRAM, 0),
  },
  "a thread when all rows are used": {
    prepare: fillProcessRows,
    call: (p) => p.world.programs.spawnThread(p.task.slot, PROGRAM, 0),
  },
  "hold the other threads": {
    prepare: second,
    call: (p) =>
      [
        p.world.processes.holdThreads(p.task.slot),
        p.world.processes.holdThreads(p.task.slot),
        p.world.processes.holdThreads(p.kernel.threadOf(p.task.slot, 2)),
      ].join(),
  },
  "let the other threads go on": {
    prepare: (p) => p.world.processes.holdThreads(second(p).slot),
    call: (p) => {
      p.world.processes.releaseThreads(p.task.slot)
      p.world.processes.releaseThreads(p.kernel.threadOf(p.task.slot, 2))
    },
  },
  "forget a child": {
    prepare: childOf,
    call: (p) => p.world.processes.forgetChild(p.children[0]!.slot),
  },
}

/** Descriptors 0 and 2 close at exec. */
function files(p: Program): void {
  pipe(p)
  open(p, "/etc")
  open(p, "/open/a")
  for (const fd of [0, 2]) p.call("fd_cloexec", fd, 1)
}
/** The caller and its second thread. That one begins another program. */
function replaced(p: Program, more: () => void = () => {}, only = NONE): void {
  const { slot } = second(p)
  files(p)
  more()
  p.world.programs.replace(slot, START, NEXT, only)
  p.end(slot, p.kernel.exitOf(slot))
}
const goesOn = (p: Program): void => p.end(p.task.slot, p.kernel.exitOf(p.task.slot))
const EXEC: Cases = {
  "begin a program": {
    isInPieces: true,
    prepare: (p) => {
      files(p)
      for (const signal of [Signal.INT, Signal.CHLD]) isOwn(p, signal, SignalMode.HANDLE)
      isOwn(p, Signal.TERM, SignalMode.IGNORE)
    },
    call: (p) => p.world.programs.prepareExec(p.task.slot),
  },
  // The row counts them, and tells the page which one has made a connection.
  "begin a third program": {
    prepare: (p) => {
      for (let i = 0; i < 2; i++) p.world.programs.prepareExec(p.task.slot)
    },
    call: (p) => p.world.programs.prepareExec(p.task.slot),
  },
  "begin a program with a signal that waited for a handler": {
    prepare: (p) => {
      isOwn(p, Signal.INT, SignalMode.HANDLE)
      p.signalProcess(p.task.pid, Signal.INT)
    },
    call: (p) => p.world.programs.prepareExec(p.task.slot),
  },
  "begin a program in a system that has file locks": {
    isInPieces: true,
    prepare: (p) => {
      somebodyLocks(p)
      open(p, "/open/a")
      p.call("fd_cloexec", 0, 1)
    },
    call: (p) => p.world.programs.prepareExec(p.task.slot),
  },
  // Readers take no lock for this. TypeScript writes it down between two of its steps, and Rust can be stopped within it.
  "say what runs": { isInPieces: true, call: (p) => p.world.programs.runs(p.task.slot, NEXT) },
  "say what runs with a long name and many arguments": {
    isInPieces: true,
    call: (p) =>
      p.world.programs.runs(p.task.slot, {
        path: `/${"directory/".repeat(3)}a-program-with-a-name`,
        args: new Uint8Array(9000).fill(65),
        name: "/scripts/a-script-with-a-long-name",
      }),
  },
  "say what runs with a path that is too long": {
    isInPieces: true,
    call: (p) => p.world.programs.runs(p.task.slot, { ...NEXT, path: `/${"p".repeat(300)}` }),
  },
  "begin a program as one of several threads": {
    // It says what runs too.
    isInPieces: true,
    prepare: (p) => {
      const { slot, pid, home } = second(p)
      thread(p, false)
      as(p, makeTask(slot, pid, home), () => mask(p, MaskChange.Block, Signal.INT))
      p.world.signals.tell(p.task.slot, 2, Signal.INT)
    },
    call: (p) => p.world.programs.replace(p.kernel.threadOf(p.task.slot, 2), START, NEXT, OTHER),
  },
  "begin a program in a thread that has to end": {
    prepare: (p) => {
      second(p)
      p.signalProcess(p.task.pid, Signal.TERM)
    },
    call: (p) => p.world.programs.replace(p.task.slot, START, NEXT),
  },
  "the last thread leaves for the next program": {
    isInPieces: true,
    prepare: replaced,
    call: goesOn,
  },
  "the last thread leaves for a program that somebody can start": {
    isInPieces: true,
    prepare: (p) => replaced(p, () => comes(p, Job.Exec)),
    call: goesOn,
  },
  "the last thread leaves for a program that one Worker can start": {
    isInPieces: true,
    prepare: (p) => replaced(p, undefined, OTHER),
    call: goesOn,
  },
  "the last thread leaves a program that was a file": {
    isInPieces: true,
    prepare: (p) => {
      runsFile(p.world, p.task.slot)
      replaced(p)
    },
    call: goesOn,
  },
  "begin a program in one of two threads of a program that was a file": {
    isInPieces: true,
    prepare: (p) => {
      runsFile(p.world, p.task.slot)
      second(p)
    },
    call: (p) => p.world.programs.replace(p.kernel.threadOf(p.task.slot, 2), START, NEXT),
  },
  "the last thread leaves for a program that gets signals": {
    isInPieces: true,
    prepare: (p) => {
      replaced(p, () => {
        mask(p, MaskChange.Block, Signal.INT)
        isOwn(p, Signal.TERM, SignalMode.HANDLE)
        giveMemory(p.kernel, p.task.slot, SOME_PAGES)
      })
      p.signalProcess(p.task.pid, Signal.INT)
    },
    call: goesOn,
  },
  "the last thread leaves for a program that was ended before": {
    isInPieces: true,
    prepare: (p) => {
      replaced(p)
      p.signalProcess(p.task.pid, Signal.TERM)
    },
    call: goesOn,
  },
  "a thread that is not the first leaves last for the next program": {
    prepare: (p) => {
      const { slot } = second(p)
      p.world.programs.replace(p.task.slot, START, NEXT)
      p.end(p.task.slot, 0)
      p.setProcessWord(slot, P.Cpu, 11)
    },
    call: (p) => p.end(p.kernel.nextThread(p.task.slot), 0),
  },
  "close the program that was read": {
    prepare: (p) => runsFile(p.world, p.task.slot),
    call: (p) => p.world.programs.closeProgram(p.task.slot),
  },
  "one of several threads leaves for the next program": {
    prepare: (p) => {
      const { slot } = second(p)
      second(p)
      p.world.programs.replace(slot, START, NEXT)
    },
    call: (p) => p.end(p.kernel.nextThread(p.task.slot), THREAD_OVER),
  },
}

/** So many memories, which nobody uses. The other Worker has the first of them too. */
function freeMemories(p: Program, count: number, sizes: readonly number[] = []): void {
  const other = comes(p)
  for (let i = 0; i < count; i++) {
    const number = giveMemory(p.kernel, p.task.slot, SOME_PAGES + i, sizes[i])
    if (i === 0) learns(other, number)
    memoryCalls(p.kernel).releaseMemory(p.task.slot)
  }
}
/** So many pages the engine may add to each. */
const SPARE = 64
/** What the table says of a memory. */
function rowOf({ kernel }: Program, memory: number): string {
  const { state, most, size, counts } = kernel.memoryAt(memory)
  return `${MemoryState[state]}:${size}/${counts}/${most}`
}
/** Keeps a memory for the process, and answers which one and what the table says of it then. */
function keeps(p: Program, wanted: Partial<MemoryNeeds> = {}, room: MemoryRoom = ALL_ROOM): string {
  const isKept = memoryCalls(p.kernel).keepMemory(p.task.slot, needs(wanted), room)
  const kept = p.kernel.keptFor(p.task.slot)
  return `${isKept} ${kept}${kept === NONE ? "" : ` ${rowOf(p, kept)}`}`
}
const lose = (p: Program, memory: number, worker: number): void => {
  p.world.words[MEMORY_BASE + memory * M.WORDS + M.Lost + (worker >>> 5)] = 1 << (worker & 31)
}
/** The process at `from` runs on in the memory, or its child does. */
const passes = ({ kernel }: Program, from: number, to: number): void =>
  change(kernel, "pass the memory", (core) => core.passMemory(from, to))
/** The page allows so many pages for all memories. No core answers that, so the tables have to say it. */
function limits({ kernel }: Program, pages: number): void {
  coreOf(kernel).limitMemories(pages)
  const limit = kernel.words[G.MemoryLimit]! - 1
  if (limit !== pages) throw new Error(`all memories may have ${limit} pages, not ${pages}`)
}
/** So many pages more count for the first memory before it grows. */
const mayGrow = ({ kernel }: Program, pages: number): void =>
  completed(coreOf(kernel).countGrowth(0, pages, GROWTH_LIMITS), "count the growth")
/** The first memory has not grown by the pages that were counted for it. */
const shrinks = ({ kernel }: Program, pages: number): void =>
  change(kernel, "take back the growth", (core) => core.undoGrowth(0, pages))
const REST = 300
/**
 * What a Worker counts and says without the lock. A case makes several such calls, and each is right by itself. What a lost Worker
 * has said goes when somebody buries it.
 */
const PAGES: Cases = {
  "count what the programs of a Worker have": {
    isInPieces: true,
    prepare: (p) => countPages(comes(p).kernel, SOME_PAGES),
    call: (p) => {
      const counts = [REST, -1].map((pages) => countPages(p.kernel, pages))
      return counts.concat(p.kernel.memoryHeld()).join()
    },
  },
  "count how many memories they are": {
    isInPieces: true,
    prepare: (p) => countMemories(comes(p).kernel, 3),
    call: (p) => {
      const counts = [2, -1].map((change) => countMemories(p.kernel, change))
      return counts.concat(p.kernel.memoriesHeld()).join()
    },
  },
  "reserve pages until there are none left": {
    isInPieces: true,
    prepare: (p) => countPages(comes(p).kernel, SOME_PAGES),
    call: (p) => {
      const most = SOME_PAGES + REST
      return [REST - 1, 2, 1, 1]
        .map((pages) => memoryCalls(p.kernel).reserveMemory(pages, most))
        .concat(p.kernel.memoryHeld() === most)
        .join()
    },
  },
  "make a memory larger, up to its end": {
    isInPieces: true,
    prepare: (p) => giveMemory(p.kernel, p.task.slot, SOME_PAGES),
    call: (p) => {
      memoryCalls(p.kernel).setMemoryPages(0, 7)
      const grown = [3, SOME_PAGES, SOME_PAGES - 10, 1].map((pages) =>
        p.kernel.growMemory(0, pages, () => {}),
      )
      return grown.concat(p.kernel.memoryPages(0)).join()
    },
  },
  "make a memory larger that another thread makes larger too": {
    isInPieces: true,
    prepare: (p) => giveMemory(p.kernel, p.task.slot, SOME_PAGES),
    call: (p) => {
      const asked: number[] = []
      const grown = p.kernel.growMemory(0, 5, (pages) => {
        asked.push(pages)
        if (asked.length === 1) p.world.words[MEMORY_BASE + M.Pages] = 11
      })
      return asked.concat(grown, p.kernel.memoryPages(0)).join()
    },
  },
  "what a Worker says about itself": {
    isInPieces: true,
    prepare: comes,
    call: ({ kernel, task, world: { jobs, programs } }) => {
      jobs.begin()
      jobs.setLoad(3)
      jobs.setActive(2)
      jobs.setSpare(true)
      programs.setRunning(task.slot, true)
      jobs.demandWorker()
      return [kernel.spareWorkers, kernel.missingWorkers(0)].join()
    },
  },
  "how long a program has run, and how much memory it has": {
    isInPieces: true,
    prepare: (p) => p.setProcessWord(p.task.slot, P.LongTimes, OTHER_TIMES),
    call: ({ kernel, task }) => {
      const times = [250, 251, 7 * HOUR, 40 * HOUR, 41 * HOUR].map((units, index) => {
        kernel.ran(task.slot, units, 0.4, index === 1 ? undefined : index + 1)
        return `${kernel.timeOf(task.slot, false)} ${kernel.ranIn(kernel.worker)}`
      })
      return times.join()
    },
  },
  "a thread falls asleep, is woken and goes on": {
    isInPieces: true,
    call: ({ kernel, task: { slot }, world: { wakes } }) => {
      const isAsleep = (): boolean =>
        kernel.proc(slot, P.Asleep) === asleepAt(kernel.proc(slot, P.Wake))
      const fallsAsleep = (): void =>
        change(kernel, "note that the thread sleeps", (core) =>
          core.fallsAsleep(slot, kernel.proc(slot, P.Wake)),
        )
      fallsAsleep()
      const seen = [isAsleep()]
      wakes.wakeProcess(slot)
      seen.push(isAsleep())
      fallsAsleep()
      change(kernel, "note that the thread goes on", (core) => core.wakesUp(slot))
      return seen.concat(isAsleep()).join()
    },
  },
  "a Worker that has nothing to do, and has": {
    isInPieces: true,
    call: ({ kernel, world: { jobs } }) => {
      jobs.begin()
      const rests = [true, false, true, true].map((idle) => {
        jobs.setIdle(idle)
        return kernel.restingSince(kernel.worker)
      })
      return rests.join()
    },
  },
  "a Worker that was told to stop is ready for nothing": {
    isInPieces: true,
    prepare: ({ world: { words }, kernel }) =>
      void (words[WORKER_BASE + kernel.worker * W.WORDS + W.State] = WorkerState.Dead),
    call: ({ world: { jobs } }) => {
      jobs.begin()
      jobs.setIdle(true)
      jobs.setIdle(false)
    },
  },
  "what the page says about its Workers": {
    isInPieces: true,
    call: ({ world: { jobs } }) => {
      jobs.setRoom(5)
      jobs.allow(OTHER, 77)
      return jobs.room
    },
  },
  "ask all Workers for a memory": {
    isInPieces: true,
    prepare: comes,
    call: ({ kernel, world: { at, tasks } }) => {
      const { kernel: other } = newWorker(kernel.memory, at, OTHER, tasks)
      const heard: boolean[] = []
      for (const each of [kernel, other])
        each.onStarving = (isExhausted) => void heard.push(isExhausted)
      for (const isExhausted of [false, true, true]) {
        kernel.starve(isExhausted)
        kernel.helpStarving()
        for (let i = 0; i < 2; i++) other.helpStarving()
      }
      return heard.join()
    },
  },
}
const MEMORIES: Cases = {
  "a memory that this Worker has made": {
    call: (p) =>
      [giveMemory(p.kernel, p.task.slot, SOME_PAGES), p.kernel.memoryOf(p.task.slot)].join(),
  },
  "one memory too many": {
    prepare: (p) => freeMemories(p, MAX_MEMORIES),
    call: (p) => tryGiveMemory(p.kernel, p.task.slot, SOME_PAGES),
  },
  "keep the first free memory": {
    prepare: (p) => freeMemories(p, 3),
    call: (p) => keeps(p, { useful: 0b111 }),
  },
  "keep the memory that is best": {
    prepare: (p) => freeMemories(p, 4),
    call: (p) => keeps(p, { useful: 0b1111, preferred: 0b1100 }),
  },
  "keep the first memory, because it is best": {
    prepare: (p) => freeMemories(p, 4),
    call: (p) => keeps(p, { useful: 0b1111, preferred: 0b0101 }),
  },
  "keep the memory that has to grow least": {
    prepare: (p) => freeMemories(p, 3, [2, 5, 4]),
    call: (p) => keeps(p, { useful: 0b111, preferred: 0b101, pages: 7, tables: 2 }),
  },
  "keep a memory that is large enough before a larger one": {
    prepare: (p) => freeMemories(p, 3, [2, 9, 7]),
    call: (p) => keeps(p, { useful: 0b111, preferred: 0b100, pages: 7 }),
  },
  "keep no memory that will not do": {
    prepare: (p) => freeMemories(p, 3),
    call: (p) => keeps(p, { useful: 0b100, preferred: 0b001 }),
  },
  "keep no memory that is lost": {
    prepare: (p) => {
      freeMemories(p, 3)
      lose(p, 0, OTHER)
      lose(p, 1, 40)
    },
    call: (p) => keeps(p, { useful: 0b111, preferred: 0b011 }),
  },
  "keep no memory that this Worker has not": {
    prepare: (p) => {
      const other = comes(p)
      const child = childOf(p)
      giveMemory(other.kernel, child.slot, SOME_PAGES)
      memoryCalls(other.kernel).releaseMemory(child.slot)
    },
    call: (p) => keeps(p, { useful: 1, preferred: 1 }),
  },
  "keep room for a memory that nobody has made": {
    call: (p) => keeps(p, { pages: 7, most: SOME_PAGES, tables: 3 }),
  },
  // The burial comes right after each stop, and no memory says any more that this Worker may still write into it.
  "keep room for a memory in a Worker that is lost": {
    isLost: true,
    prepare: (p) => giveMemory(p.kernel, p.task.slot, SOME_PAGES),
    call: (p) => keeps(p, { pages: 7, most: SOME_PAGES, tables: 3 }),
  },
  "keep more than before, and less": {
    call: (p) =>
      [7, 9, 4].map((pages) => keeps(p, { pages, most: 10 * pages, tables: pages })).join(" "),
  },
  "keep more of a memory that is there": {
    prepare: (p) => freeMemories(p, 1, [5]),
    call: (p) => [3, 9, 4].map((pages) => keeps(p, { useful: 1, pages })).join(" "),
  },
  "keep a memory that is there in place of one that nobody has made": {
    prepare: (p) => {
      memoryCalls(p.kernel).expectKept(
        p.task.slot,
        needs({ pages: 9, most: 9, tables: 1 }),
        ALL_ROOM,
      )
      giveMemory(p.kernel, childOf(p).slot, SOME_PAGES, 4)
      memoryCalls(p.kernel).releaseMemory(p.children[0]!.slot)
    },
    call: (p) => {
      const room = { shared: 14, all: 14 }
      const all = [
        keeps(p, { useful: 0b10, pages: 14, tables: 1 }, room),
        keeps(p, { useful: 0b10, pages: 13, tables: 1 }, room),
        keeps(p, { useful: 0b10, pages: 2 }, room),
      ]
      return all.concat(rowOf(p, 0)).join(" ")
    },
  },
  "keep one memory too many": {
    prepare: (p) => freeMemories(p, MAX_MEMORIES),
    call: (p) => keeps(p),
  },
  "keep as much as all shared memories may have, and not more": {
    prepare: (p) => freeMemories(p, 2, [3, 4]),
    call: (p) =>
      [17, 16]
        .map((shared) => keeps(p, { pages: 7, tables: 3 }, { ...ALL_ROOM, shared }))
        .join(" "),
  },
  "keep as much as all programs may have, and not more": {
    prepare: (p) => {
      freeMemories(p, 2, [3, 4])
      countPages(comes(p).kernel, 20)
    },
    call: (p) =>
      [36, 37]
        .map((all) => keeps(p, { pages: 7, tables: 3 }, { ...ALL_ROOM, all }))
        .concat(`${p.kernel.memoryHeld()}`)
        .join(" "),
  },
  "keep as much as the page allows, and not more": {
    prepare: (p) => freeMemories(p, 2),
    call: (p) => {
      const first = 2 * SOME_PAGES + 1 + 2 * SPARE
      return [first + 49 + SPARE, first + 50 + SPARE, first + 50 + SPARE, first + 51 + SPARE]
        .map((limit, at) => {
          limits(p, limit)
          return keeps(p, { most: at < 2 ? 50 : 51, spare: SPARE })
        })
        .concat(`${p.kernel.memoryLeft(SPARE)}`)
        .join(" ")
    },
  },
  "keep a memory that is there when the page allows nothing": {
    prepare: (p) => {
      freeMemories(p, 1, [5])
      limits(p, 0)
    },
    call: (p) => [keeps(p, { useful: 1, pages: 7 }), keeps(p)].join(" "),
  },
  "make a memory that was kept, and begin there": {
    prepare: (p) =>
      memoryCalls(p.kernel).expectKept(
        p.task.slot,
        needs({ pages: 7, most: 9, tables: 3 }),
        ALL_ROOM,
      ),
    call: (p) => {
      memoryCalls(p.kernel).madeMemory(p.task.slot, 7)
      const made = rowOf(p, 0)
      memoryCalls(p.kernel).useMemory(p.task.slot)
      return `${made} ${rowOf(p, 0)} ${p.kernel.memoryOf(p.task.slot)} ${p.kernel.keptFor(p.task.slot)}`
    },
  },
  "make and begin what nobody has kept": {
    call: (p) => {
      memoryCalls(p.kernel).madeMemory(p.task.slot, 7)
      memoryCalls(p.kernel).useMemory(p.task.slot)
      return `${rowOf(p, 0)} ${p.kernel.memoryOf(p.task.slot)}`
    },
  },
  "give up what was kept": {
    prepare: (p) => {
      freeMemories(p, 1, [5])
      memoryCalls(p.kernel).expectKept(childOf(p).slot, needs({ useful: 1, pages: 7 }), ALL_ROOM)
      memoryCalls(p.kernel).expectKept(p.task.slot, needs(), ALL_ROOM)
    },
    call: (p) => {
      memoryCalls(p.kernel).giveUpMemory(p.children[0]!.slot)
      memoryCalls(p.kernel).giveUpMemory(p.task.slot)
      return `${rowOf(p, 0)} ${rowOf(p, 1)} ${p.kernel.sharedHeld()}`
    },
  },
  "end with something that was kept": {
    prepare: (p) =>
      memoryCalls(p.kernel).expectKept(childOf(p).slot, needs({ pages: 7 }), ALL_ROOM),
    call: (p) => {
      p.end(p.children[0]!.slot, 0)
      return rowOf(p, 0)
    },
  },
  "hand on what was kept": {
    prepare: (p) => memoryCalls(p.kernel).expectKept(p.task.slot, needs({ pages: 7 }), ALL_ROOM),
    call: (p) => {
      const child = childOf(p)
      memoryCalls(p.kernel).passKept(p.task.slot, child.slot)
      return `${p.kernel.keptFor(p.task.slot)} ${p.kernel.keptFor(child.slot)}`
    },
  },
  "get a memory back, and need no other": {
    prepare: (p) => {
      memoryCalls(p.kernel).expectKept(p.task.slot, needs({ pages: 7 }), ALL_ROOM)
      giveMemory(p.kernel, childOf(p).slot, SOME_PAGES)
    },
    call: (p) => {
      passes(p, p.children[0]!.slot, p.task.slot)
      return `${rowOf(p, 0)} ${rowOf(p, 1)} ${p.kernel.memoryOf(p.task.slot)}`
    },
  },
  "count a memory before it grows": {
    prepare: (p) => giveMemory(p.kernel, p.task.slot, SOME_PAGES, 5),
    call: (p) => {
      const most = { ...GROWTH_LIMITS, shared: 13, pages: 13 }
      const grown = [9, 4, 4, 1].map(
        (delta) => `${coreOf(p.kernel).countGrowth(0, delta, most)} ${rowOf(p, 0)}`,
      )
      return grown.join(", ")
    },
  },
  "count a memory before it grows as large as was kept": {
    prepare: (p) => {
      freeMemories(p, 1, [5])
      memoryCalls(p.kernel).expectKept(
        p.task.slot,
        needs({ useful: 1, pages: 7, tables: 2 }),
        ALL_ROOM,
      )
    },
    call: (p) => {
      const isCounted = coreOf(p.kernel).countGrowth(0, 2, {
        ...GROWTH_LIMITS,
        shared: 0,
        pages: 0,
      })
      const counted = rowOf(p, 0)
      shrinks(p, 2)
      return `${isCounted} ${counted} ${rowOf(p, 0)}`
    },
  },
  "a memory did not grow": {
    prepare: (p) => {
      giveMemory(p.kernel, p.task.slot, SOME_PAGES, 6)
      mayGrow(p, 3)
    },
    call: (p) => {
      // A second thread grows while the first waits for the engine. Only the first growth fails.
      mayGrow(p, 2)
      const both = rowOf(p, 0)
      shrinks(p, 3)
      return `${both} ${rowOf(p, 0)}`
    },
  },
  "learn a memory": {
    prepare: (p) => giveMemory(comes(p).kernel, p.task.slot, SOME_PAGES),
    call: (p) => learns(p, 0),
  },
  "lend a memory to a child": {
    prepare: (p) => [childOf(p), giveMemory(p.kernel, p.task.slot, SOME_PAGES)],
    call: (p) => passes(p, p.task.slot, p.children[0]!.slot),
  },
  "give a memory back, as a thread": {
    prepare: (p) => [second(p), giveMemory(p.kernel, p.task.slot, SOME_PAGES)],
    call: (p) => void memoryCalls(p.kernel).releaseMemory(p.kernel.threadOf(p.task.slot, 2)),
  },
  "give back a memory that nobody has": {
    call: (p) => void memoryCalls(p.kernel).releaseMemory(p.task.slot),
  },
}
export const JOB_CASES: Cases = joined(JOBS, THREADS, EXEC, PAGES, MEMORIES)
