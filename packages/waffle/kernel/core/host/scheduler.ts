/** Scheduling decisions see the same table rows on either core. Only the chosen core may claim the job. */
import type { HostCalls } from "../host-calls.ts"
import { longTime, LongTime } from "../long-times.ts"
import { sharedNow } from "../../../store/clock.ts"
import { rowOf } from "../../tables/apps.ts"
import {
  Doing,
  WORD_BYTES,
  G,
  Kept,
  Job,
  KNOWN_BASE,
  KNOWN_WORDS,
  Knows,
  LANES,
  M,
  MAX_WORKERS,
  MEMORY_BASE,
  NO_BIRTH,
  NONE,
  P,
  PROC_BASE,
  ProcState,
  PROGRAM_WORDS,
  QUEUE_BASE,
  Signal,
  T,
  W,
  WORKER_BASE,
  WorkerState,
  WOULD_BLOCK,
} from "../../tables/layout.ts"
import type { JobRequest } from "../../tables/process.ts"
import { TableOwner } from "./table-owner.ts"

/** The byte beside the word of one of its times. */
export const byteOf = (slot: number, which: LongTime): number =>
  (rowOf(slot) + P.LongTimes) * WORD_BYTES + which

const WORD_BITS = 32
/** What a Worker has to know about a program for a job of `kind`. */
function knowledgeFor(kind: Job): Knows {
  if (kind === Job.Resume) return Knows.Forks
  return kind === Job.ResumeWhole ? Knows.AllForks : Knows.Start
}

/** The word with the bit of `module`, which is the number of a program in the image. */
export const knownAt = (worker: number, module: number, kind: Job): number =>
  KNOWN_BASE + worker * KNOWN_WORDS + knowledgeFor(kind) * PROGRAM_WORDS + (module >>> 5)

/** A process in the queue goes to a busy Worker after this time when no other Worker is on its way. The page may be too busy to start one. */
const PATIENCE_MS = 100

/** So long it waits for one that is. Most browsers need less, but a start can also fail without a word. */
const START_PATIENCE_MS = 1000

/** Milliseconds for all agents of the page. Only differences mean something, and it wraps around. */
export const queueClock = (): number => sharedNow() | 0

export class Scheduler extends TableOwner {
  /** First slot visited the last time more than one process woke up. */
  protected firstWoken = 0
  /** Milliseconds for which programs have run in this Worker, or `NONE` before the first. */
  private ranMs = NONE
  /** Runs when another Worker has no memory for a program. `isExhausted` when it was the engine that had none. */
  onStarving: ((isExhausted: boolean) => void) | undefined
  /** What `G.Starving` and `G.Exhausted` were when this Worker last gave up its own. */
  protected starved = 0
  protected exhausted = 0
  /** The earliest moment at which one of the files that were asked for is ready by itself, as `sharedNow` counts. */
  soonest = Infinity
  /** The core in Rust has closed the last use of a file in a folder of the computer. Without the lock. Answers 0 or a negative errno. */
  onClosedInFolder: ((ticket: number) => number) | undefined

  /** Counts every wake-up for this Worker. */
  get workerWake(): number {
    return Atomics.load(this.words, WORKER_BASE + this.worker * W.WORDS + W.Wake)
  }

  get workerWakeAt(): number {
    return WORKER_BASE + this.worker * W.WORDS + W.Wake
  }

  block(slot: number): number {
    this.parkedAt = Atomics.load(this.words, PROC_BASE + slot * P.WORDS + P.Wake)
    return WOULD_BLOCK
  }

  /** For a wait that only time or a signal ends. */
  blockUntil(slot: number): number {
    return this.block(slot)
  }

  /** For a stopped process. Zero when it went on in this moment. */
  blockWhileStopped(slot: number): number {
    const blocked = this.block(slot)
    return this.isStopped(slot) ? blocked : 0
  }

  /** Whether the threads of this process may not go on. */
  mustHold(home: number): boolean {
    return this.proc(home, P.Still) !== 0
  }

  /** Whether they all stand still. Ask again after a wake. */
  areHeld(caller: number): boolean {
    this.parkedAt = this.proc(caller, P.Wake)
    for (let slot = this.proc(caller, P.Home); slot !== NONE; slot = this.nextThread(slot))
      if (slot !== caller && this.proc(slot, P.Active) !== 0) return false
    return true
  }

  /** Signals are deferred, and one waits that would run a handler, or stop or end the process. */
  isPutOff(slot: number): boolean {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const pending =
      Atomics.load(words, row + P.Pending) | words[rowOf(words[row + P.Home]!) + P.Shared]!
    return words[row + P.Critical] !== 0 && (pending & ~words[row + P.Blocked]!) !== 0
  }

  /** The signals whose handlers are due, or will be when the process goes on after a stop. */
  protected due(slot: number): number {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const home = rowOf(words[row + P.Home]!)
    const pending = Atomics.load(words, row + P.Pending) | words[home + P.Shared]!
    if (pending === 0 || words[row + P.Critical] !== 0 || words[home + P.After] !== Job.None)
      return 0
    return pending & words[home + P.Caught]! & ~words[row + P.Blocked]!
  }

  /** The handler of one of these signals is due, one bit each. */
  isDue(slot: number, signals: number): boolean {
    return (this.due(slot) & signals) !== 0
  }

  deliverable(slot: number): boolean {
    return this.due(slot) !== 0 && this.proc(this.proc(slot, P.Home), P.Stopped) === 0
  }

  /**
   * Whether a process, or a thread of one, belongs to a background job. With job control the job has a process group that is not its
   * terminal's foreground group. Without it, POSIX has the shell ignore SIGINT for the job, and `exec` keeps that.
   */
  isBackground(slot: number): boolean {
    const home = this.proc(slot, P.Home)
    const terminal = this.proc(home, P.Terminal) - 1
    if (terminal >= 0 && this.terminalWord(terminal, T.Foreground) !== this.proc(home, P.Group))
      return true
    return (this.proc(home, P.Ignored) & (1 << Signal.INT)) !== 0
  }

  freeSlot(isForPage = false): number {
    const { words } = this
    const { processes } = this.at
    const end = isForPage ? processes : processes - Kept.Procs
    for (let slot = 0; slot < end; slot++)
      if (
        words[PROC_BASE + slot * P.WORDS + P.State] === ProcState.Free &&
        words[PROC_BASE + slot * P.WORDS + P.HeldBy] === 0
      )
        return slot
    return NONE
  }

  /** Whether no more process can start. */
  get isFull(): boolean {
    return this.freeSlot() === NONE || this.isAtLimit
  }

  get isAtLimit(): boolean {
    const { words } = this
    if (words[G.Over]) return true
    const limit = words[G.ProcessLimit]!
    if (limit === 0) return false
    let programs = 0
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      const row = PROC_BASE + slot * P.WORDS
      const state = words[row + P.State]!
      if ((state === ProcState.Running && words[row + P.Worker] !== 0) || state === ProcState.Ready)
        programs++
    }
    return programs >= limit
  }

  /** The memory that is kept for the process of `slot`, or NONE. */
  keptFor(slot: number): number {
    return this.proc(this.proc(slot, P.Home), P.KeptMemory) - 1
  }

  protected noteStarvation(isExhausted: boolean, count: number): void {
    const seen = isExhausted ? this.exhausted : this.starved
    // Another Worker has asked too since the last look, which is still to be heard.
    if (count !== ((seen + 1) | 0)) return
    if (isExhausted) this.exhausted = count
    else this.starved = count
  }

  /** Gives up what this Worker only keeps, once each time that another one had no memory. */
  helpStarving(): void {
    const { words, starved, exhausted } = this
    this.starved = Atomics.load(words, G.Starving)
    this.exhausted = Atomics.load(words, G.Exhausted)
    const isExhausted = this.exhausted !== exhausted
    if (isExhausted || this.starved !== starved) this.onStarving?.(isExhausted)
  }

  /** How many processes are in the queue. Without the lock, so only a hint. */
  get queued(): number {
    return Atomics.load(this.words, G.Queued)
  }

  /** How many more Workers may come. The page changes it. */
  get room(): number {
    return Atomics.load(this.words, G.Room)
  }

  set room(workers: number) {
    if (!this.core?.setRoom(workers)) Atomics.store(this.words, G.Room, workers)
  }

  /** This Worker says that there should be one with nothing to do, for whatever starts next. */
  get needsSpare(): boolean {
    return this.words[WORKER_BASE + this.worker * W.WORDS + W.Spare] === 1
  }

  set needsSpare(needs: boolean) {
    if (!this.core?.setSpare(needs))
      this.words[WORKER_BASE + this.worker * W.WORDS + W.Spare] = Number(needs)
  }

  /** How many Workers have nothing to do, beside the one that somebody may need. Negative when that one is missing. */
  get spareWorkers(): number {
    let idle = 0
    let needed = 0
    for (let row = WORKER_BASE; row < WORKER_BASE + MAX_WORKERS * W.WORDS; row += W.WORDS) {
      if (this.words[row + W.State] === WorkerState.Idle) idle++
      needed = Math.max(needed, this.words[row + W.Spare]!)
    }
    return idle - needed
  }

  /** How many Workers the page should start now, while `starting` others are on their way. */
  missingWorkers(starting: number): number {
    // An idle Worker may lack what a queued process needs, so it does not count for the queue.
    return Math.max(0, this.queued + Number(this.spareWorkers < 0) - starting)
  }

  /**
   * The stamp of when `worker` last had something to do, or -1 when it has something now or a process that waits. The page
   * asks, to end those that it does not need any more.
   */
  restingSince(worker: number): number {
    const row = WORKER_BASE + worker * W.WORDS
    const rests =
      Atomics.load(this.words, row + W.State) === WorkerState.Idle && this.words[row + W.Load] === 0
    return rests ? this.words[row + W.Used]! : NONE
  }

  /** How long ago the process in `slot` was sent, in milliseconds. */
  queueTime(slot: number, now = queueClock()): number {
    // The clock of a computer can be put back. Then the time says nothing, and the process has waited enough.
    return Math.abs((now - this.words[QUEUE_BASE + slot]!) | 0)
  }

  /** The same for the one that this Worker would take first, or -1 when there is none. */
  get longestQueueTime(): number {
    const slot = this.queuedJob()
    return slot === NONE ? NONE : this.queueTime(slot)
  }

  /**
   * Whether a busy Worker should take a process from the queue: no other Worker will come soon, and of those that could
   * take it this one has the least to do.
   */
  get mayShare(): boolean {
    const slot = this.queuedJob()
    if (slot === NONE || this.mayStillStart(this.queueTime(slot))) return false
    return (
      this.leastActive((worker) => this.canStart(rowOf(slot), worker)) >= this.active(this.worker)
    )
  }

  /** Whether a new Worker is likely to take a process that has `waited` in the queue for so long. */
  private mayStillStart(waited: number): boolean {
    if (this.room === 0) return false
    if (waited <= PATIENCE_MS) return true
    // Each takes one. Those that are too many share the Workers that there are.
    return waited <= START_PATIENCE_MS && this.queued <= this.startingWorkers
  }

  /** How many Workers the page has begun to start that take no processes yet. */
  private get startingWorkers(): number {
    let starting = 0
    for (let row = WORKER_BASE; row < WORKER_BASE + LANES * W.WORDS; row += W.WORDS)
      if (this.words[row + W.State] === WorkerState.Off && this.words[row + W.Birth] !== NO_BIRTH)
        starting++
    return starting
  }

  /** Whether a process that leaves this busy Worker could have a better place. Without the lock, so only a hint. */
  isWorthLeaving(module: number, kind: Job): boolean {
    // Its own place in this Worker goes with it.
    return (
      this.room > 0 ||
      this.hasIdleWorker(module, kind) ||
      this.leastActive((worker) => this.knows(module, kind, worker)) < this.active(this.worker) - 1
    )
  }

  /** What the least busy of the other Workers that `could` take a process has to do. One that has nothing to do yet has just been given something. */
  private leastActive(could: (worker: number) => boolean): number {
    let least = Infinity
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      if (
        worker === this.worker ||
        this.words[WORKER_BASE + worker * W.WORDS + W.State] !== WorkerState.Busy
      )
        continue
      if (!could(worker)) continue
      least = Math.min(least, Math.max(1, this.active(worker)))
    }
    return least
  }

  private active(worker: number): number {
    return this.words[WORKER_BASE + worker * W.WORDS + W.Active]!
  }

  private knows(module: number, kind: Job, worker = this.worker): boolean {
    // Any Worker can read a program from its file.
    if (module === NONE) return kind === Job.Exec || kind === Job.Begin
    return (this.words[knownAt(worker, module, kind)]! & (1 << (module % WORD_BITS))) !== 0
  }

  protected hasMemory(worker: number, memory: number): boolean {
    return (
      memory === NONE ||
      (this.words[MEMORY_BASE + memory * M.WORDS + M.Known + (worker >>> 5)]! &
        (1 << (worker % WORD_BITS))) !==
        0
    )
  }

  /** The one with the lowest number, so that those added last have the least to do and can go again. */
  protected idleWorker(module: number, kind: Job, memory = NONE): number {
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      if (
        worker !== this.worker &&
        this.isIdle(worker, module, kind) &&
        this.hasMemory(worker, memory)
      )
        return worker
    }
    return NONE
  }

  /** Whether `worker` is idle and has what such a job needs. Without the lock, so only a hint, like the next one. */
  isIdle(worker: number, module: number, kind: Job): boolean {
    return (
      this.words[WORKER_BASE + worker * W.WORDS + W.State] === WorkerState.Idle &&
      this.knows(module, kind, worker)
    )
  }

  /** The same for any other Worker. */
  hasIdleWorker(module: number, kind: Job): boolean {
    return this.idleWorker(module, kind) !== NONE
  }

  /** The one that has waited longest, and the first of those that have waited equally long. */
  protected queuedJob(): number {
    const { words } = this
    if (words[G.Queued] === 0) return NONE
    // For all of them. With a later time for each, the last would seem to have waited longest.
    const now = queueClock()
    let best = NONE
    let longest = NONE
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      const row = rowOf(slot)
      if (words[row + P.State] !== ProcState.Ready || !this.canStart(row, this.worker)) continue
      const waited = this.queueTime(slot, now)
      if (waited <= longest) continue
      best = slot
      longest = waited
    }
    return best
  }

  private canStart(row: number, worker: number): boolean {
    const kind = this.words[row + P.Job]!
    return (
      this.knows(this.words[row + P.JobModule]!, kind, worker) &&
      this.hasMemory(worker, this.memoryOfJob(row, kind, this.words[row + P.JobFrom]!))
    )
  }

  /** A thread joins its process. A fork needs its own memory or a kept one that was already made. */
  protected memoryOfJob(row: number, kind: Job, from: number): number {
    if (kind === Job.Thread) return from
    if (kind !== Job.Resume && kind !== Job.ResumeWhole) return NONE
    const memory = this.words[row + P.Memory]! - 1
    // Below NONE it has only a list of mappings, for the memory that is kept for it.
    if (memory > NONE) return memory
    const kept = this.words[row + P.KeptMemory]! - 1
    return kept !== NONE && this.words[MEMORY_BASE + kept * M.WORDS + M.Size] !== 0 ? kept : NONE
  }

  takeJob(slot: number): JobRequest {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const job = {
      kind: words[row + P.Job]!,
      module: words[row + P.JobModule]!,
      block: words[row + P.JobBlock]!,
      value: words[row + P.JobValue]!,
      bytes: words[row + P.JobBytes]!,
      arena: words[row + P.JobArena]!,
      from: words[row + P.JobFrom]!,
    }
    return job
  }
  protected takeFrom(core: HostCalls, on: (slot: number) => void): void {
    let [first, last] = [NONE, this.firstWoken]
    // Others may keep waking processes here. They move this Worker's wake word again, so it comes back for those.
    for (let left = this.at.maskWords * WORD_BITS; left > 0; left--) {
      const slot = core.takeWoken(last)
      if (slot === NONE) break
      if (first === NONE) first = slot
      last = slot
      on(slot)
    }
    if (first !== NONE && first !== last) this.firstWoken = first
  }

  /** Makes the program in a memory larger. `reserve` makes room for that many pages, or throws. Answers the old size, or -1. */
  growMemory(memory: number, delta: number, reserve: (pages: number) => void): number {
    const at = MEMORY_BASE + memory * M.WORDS
    for (;;) {
      const pages = this.memoryPages(memory)
      const wanted = pages + (delta >>> 0)
      if (wanted > this.words[at + M.Maximum]!) return -1
      try {
        reserve(wanted)
      } catch {
        return -1
      }
      if (
        this.core?.growMemory(memory, pages, wanted) ??
        Atomics.compareExchange(this.words, at + M.Pages, pages, wanted) === pages
      )
        return pages
    }
  }

  /** The time that a thread has run, or with `all` every thread of its process, in units of 0.01 ms. */
  timeOf(slot: number, all: boolean): number {
    if (!all) return this.longTime(slot, P.Cpu, LongTime.Cpu)
    const home = this.proc(slot, P.Home)
    let sum = this.longTime(home, P.CpuPast, LongTime.Past)
    for (let at = home; at !== NONE; at = this.nextThread(at))
      sum += this.longTime(at, P.Cpu, LongTime.Cpu)
    return sum
  }
  /** The time of the children that the process of a thread has waited for, with that of their own children. */
  childrenTime(slot: number): number {
    return this.longTime(this.proc(slot, P.Home), P.CpuChildren, LongTime.Children)
  }
  private longTime(slot: number, field: P, which: LongTime): number {
    return longTime(this.proc(slot, field), this.bytes[byteOf(slot, which)]!)
  }
  /** Milliseconds for which programs have run in a Worker. */
  ranIn(worker: number): number {
    return this.words[WORKER_BASE + worker * W.WORDS + W.Ran]!
  }
  protected elapsed(moreMs: number): number {
    this.ranMs = (this.ranMs === NONE ? this.ranIn(this.worker) : this.ranMs) + moreMs
    // Rounded up, so that no process has run for longer than all Workers together.
    return Math.ceil(this.ranMs)
  }

  /** One line per process and Worker, for a hang. */
  describe(): string[] {
    const lines: string[] = [`lock ${this.mutex.holder}`]
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      if (this.proc(slot, P.State) === ProcState.Free) continue
      lines.push(
        `${slot}: State ${this.proc(slot, P.State)}, Status ${this.proc(slot, P.Status)}, Pid ${this.proc(slot, P.Pid)}, Parent ${this.proc(slot, P.Parent)}, Home ${this.proc(slot, P.Home)}, Worker ${this.proc(slot, P.Worker)}, Kill ${this.proc(slot, P.Kill)}, Pending ${this.proc(slot, P.Pending)}, Blocked ${this.proc(slot, P.Blocked)}, Caught ${this.proc(slot, P.Caught)}, Job ${this.proc(slot, P.Job)}, Wake ${this.proc(slot, P.Wake)}, Suspended ${this.proc(slot, P.Suspended)}, Critical ${this.proc(slot, P.Critical)}, Threads ${this.proc(slot, P.Threads)}, Futex ${this.proc(slot, P.Futex)}, Exit ${this.proc(slot, P.Exit)}, Still ${this.proc(slot, P.Still)}, Active ${this.proc(slot, P.Active)}`,
      )
    }
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      const row = WORKER_BASE + worker * W.WORDS
      if (this.words[row + W.State])
        lines.push(
          `worker ${worker}: state ${this.words[row + W.State]}, wake ${this.words[row + W.Wake]}, doing ${Doing[this.words[row + W.Doing]!]}`,
        )
    }
    lines.push(`disk Worker: doing ${Doing[this.words[G.DiskDoing]!]}`)
    return lines
  }
}
