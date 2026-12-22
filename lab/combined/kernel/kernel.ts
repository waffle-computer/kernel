// The kernel's tables and the operations on them. Every Worker runs this code on the same shared
// words. One lock guards all of it, and the file store too. Every change to a live word is first noted in the
// undo log, so a Worker that dies or throws halfway leaves enough behind to undo its update.
import { Head, type Layout, UNDO_PAIRS } from "../../files/src/shared/layout.ts"
import { SharedLock } from "../../files/src/shared/lock.ts"
import { settle } from "../../files/src/shared/undo.ts"
import {
  Access,
  BLOCK_BASE,
  BLOCK_BYTES,
  DATA_BASE,
  Doing,
  Errno,
  exited,
  F,
  FD_CLOEXEC,
  FD_FILE,
  FD_PREOPEN,
  FILE_ACCESS,
  FILE_BASE,
  FILE_FLAGS,
  FILE_PATH_ONLY,
  FileKind,
  G,
  I,
  isStored,
  Job,
  MASK_WORDS,
  MAX_BLOCKS,
  MAX_FDS,
  MAX_FILES,
  MAX_PIPES,
  MAX_PROCS,
  MAX_SIGNAL,
  MAX_TERMINALS,
  MAX_WORKERS,
  NONE,
  P,
  PIPE_BASE,
  PIPE_BUF,
  PIPE_BYTES,
  PROC_BASE,
  ProcState,
  QUEUE_BASE,
  Signal,
  signaled,
  T,
  TERMINAL_BASE,
  TERMIOS_WORDS,
  W,
  WORKER_BASE,
  WorkerState,
  WOULD_BLOCK,
} from "./layout.ts"
import { bufferOf } from "./memory.ts"

const LOW_BITS = 32
const FIRST_PID = 2
const ALL_FDS = MAX_FDS
const NAP_BYTES = 1024
/** Block tags: 0 is free, then one per process, one per pipe, one per Worker that may still write. */
const PIPE_TAG = MAX_PROCS + 1
const QUARANTINE_TAG = PIPE_TAG + MAX_PIPES
const NONBLOCK = 4
/** The word of a Worker that says whether it has what a job of `kind` needs from the module. */
function modulesFor(kind: Job, module: number): W {
  if (kind === Job.Resume) return module < LOW_BITS ? W.ForksLow : W.ForksHigh
  return module < LOW_BITS ? W.ModulesLow : W.ModulesHigh
}
/** A process in the queue goes to a busy Worker after this time. It is longer than the start of a Worker takes. */
const PATIENCE_MS = 100
const lowest = (mask: number) => 31 - Math.clz32(mask & -mask)

const bitOf = (signal: number) => 1 << signal
/** Milliseconds for all agents of the page, as far as their clocks agree. Only differences mean something, and it wraps around. */
const clock = (): number => (performance.timeOrigin + performance.now()) | 0
const UNCATCHABLE = bitOf(Signal.KILL) | bitOf(Signal.STOP)
/** Signals without effect unless handled. Stopping a process is not part of the lab. */
const DISCARDED = [Signal.CHLD, Signal.CONT, Signal.STOP, Signal.TSTP, Signal.TTIN, Signal.TTOU, Signal.URG, Signal.WINCH]
  .reduce((mask, signal) => mask | bitOf(signal), 0)
export enum MaskChange {
  Block = 0,
  Unblock = 1,
  Set = 2,
}
export enum Disposition {
  Default = 0,
  Ignore = 1,
  Handle = 2,
}
/** Which children `wait` looks at. */
export enum WaitFor {
  Any = 0,
  Pid = 1,
  Group = 2,
}
/** `poll` bits. */
export enum Ready {
  In = 1,
  Out = 4,
  Err = 8,
  Hup = 16,
  Invalid = 32,
}
export interface PollRequest {
  readonly fd: number
  readonly want: number
  revents: number
}

export class Condemned extends Error {}
/** What the file store does inside a change of the kernel. The lock is held. */
export interface Handles {
  /** The last descriptor of an open file is gone, and its handle goes in the same change. */
  release(handle: number): void
  /** The change is made. Free what nothing names or holds any more. The lock stays. */
  settle(): void
  /** Undo or finish what the holder of the lock left half done, in any table. Returns how many words, or minus those of a finished change. */
  mend(): number
}
export interface JobRequest {
  readonly kind: Job
  readonly module: number
  readonly block: number
  readonly value: number
  readonly bytes: number
  readonly arena: number
  readonly from: number
}

export class Kernel {
  readonly shared: SharedArrayBuffer
  readonly words: Int32Array
  readonly bytes: Uint8Array
  /** The caller's wake word as it was when an operation answered WOULD_BLOCK. */
  parkedAt = 0
  /** A process of this Worker may go on. */
  onWake: ((slot: number) => void) | undefined
  /** The file store, for a kernel that has one. */
  handles: Handles | undefined
  /** Test hook, called after each noted store and at the lock's edges. */
  chaos: (() => void) | undefined
  /** Longest sleep without a break, or 0 for sleeping until woken. */
  napMs = 0
  /** Runs before a sleep while another Worker cannot get a Wasm memory. */
  onStarving: (() => void) | undefined
  protected afterNap: ArrayBuffer | undefined
  /** Blocks a new pipe gets, a power of two. */
  pipeBlocks = PIPE_BYTES / BLOCK_BYTES
  readonly mutex: SharedLock
  private readonly log: number
  private readonly count: number
  private readonly never = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  private readonly wakes: number[] = []
  /** The descriptor and the row for the file that is being opened. */
  private nextFd = NONE
  private nextFile = NONE

  constructor(
    readonly memory: WebAssembly.Memory,
    /** Of the store, which has the lock and the undo log. */
    readonly at: Layout,
    readonly worker: number,
  ) {
    const shared = bufferOf(memory)
    this.shared = shared
    this.words = new Int32Array(shared)
    this.bytes = new Uint8Array(shared)
    this.mutex = new SharedLock(new Int32Array(shared, at.base * Int32Array.BYTES_PER_ELEMENT), worker + 1)
    this.mutex.onRetired = () => {
      throw new Condemned("this Worker was told to stop")
    }
    this.log = at.base + at.undo
    this.count = at.base + Head.UNDO
  }

  // The lock

  lock(): void {
    this.take()
    this.chaos?.()
  }

  private take(): void {
    if (!this.mutex.take()) return
    // An update of ours threw and even its undo ran out of stack, or this is the page, which took the lock ahead.
    this.words[G.WordsUndone]! += Math.abs(this.mend())
    this.wakes.length = 0
  }
  /** Undoes or finishes what the holder of the lock left half done, and says how many words that were. The lock is ours. */
  private mend(): number {
    return this.handles ? this.handles.mend() : settle(this.words, this.at)
  }

  /** For the page, which may not sleep. The next update takes the lock as it is. */
  async lockAsync(): Promise<void> {
    await this.mutex.takeAsync()
  }

  /** Changes a word that others may already rely on. */
  private set(at: number, value: number): void {
    const { words } = this
    const noted = words[this.count]!
    if (noted === UNDO_PAIRS) throw new RangeError("kernel update too large")
    const entry = this.log + noted * 2
    words[entry] = at
    words[entry + 1] = words[at]!
    words[this.count] = noted + 1
    words[at] = value
    if (this.chaos) this.chaos()
  }

  /**
   * The tables are whole here, so what came before need not be undone. Long updates, like ending a
   * process, use it after each step to keep the log short. The lock stays held.
   */
  private savepoint(): void {
    this.words[this.count] = 0
    this.handles?.settle()
  }

  /** The update is complete once the count is zero. Wakes follow the unlock. */
  commit(): void {
    Atomics.store(this.words, this.count, 0)
    this.chaos?.()
    this.handles?.settle()
    this.mutex.drop()
    this.chaos?.()
    this.flush()
  }

  /**
   * What an update leaves to do after the lock. A process sees that its wake word moved, and the Worker
   * where it lives sleeps on one word for all its processes.
   */
  private flush(): void {
    const { wakes, words } = this
    for (let i = 0; i < wakes.length; i++) this.wakeOne(wakes[i]!)
    wakes.length = 0
  }

  private wakeOne(at: number): void {
    const { words } = this
    Atomics.add(words, at, 1)
    if (at < PROC_BASE || at >= FILE_BASE) return void Atomics.notify(words, at)
    const slot = Math.floor((at - PROC_BASE) / P.WORDS)
    const worker = Atomics.load(words, PROC_BASE + slot * P.WORDS + P.Worker)
    if (worker === this.worker) return this.onWake?.(slot)
    if (worker !== NONE) this.wakeWorker(worker)
  }

  wakeWorker(worker: number): void {
    const at = WORKER_BASE + worker * W.WORDS + W.Wake
    Atomics.add(this.words, at, 1)
    Atomics.notify(this.words, at)
  }

  /** Something outside the tables that `slot` waits for has happened. */
  wakeProcess(slot: number): void {
    this.wakeOne(PROC_BASE + slot * P.WORDS + P.Wake)
  }

  /** Takes back the update that is being made. */
  private undoAll(): void {
    settle(this.words, this.at)
  }

  /** Runs one update. A throw inside, such as a guest's exhausted stack, changes nothing. */
  private update<T>(change: () => T): T {
    this.lock()
    try {
      const result = change()
      this.commit()
      return result
    } catch (error) {
      this.abandon()
      throw error
    }
  }

  /**
   * Undoes an update that threw, or finishes it if it was over but for what follows it. If the throw came after the unlock, somebody else may hold the lock
   * already, and there is nothing left to undo. This may run out of stack too: then the lock stays
   * ours, and the next call finishes the job.
   */
  private abandon(): void {
    if (this.mutex.held()) {
      this.mend()
      this.mutex.drop()
    }
    this.flush()
  }

  /** Says what this Worker does now, and answers what it did before. */
  doing(what: Doing): Doing {
    const at = this.worker < MAX_WORKERS ? WORKER_BASE + this.worker * W.WORDS + W.Doing : G.DiskDoing
    const before = this.words[at] as Doing
    this.words[at] = what
    return before
  }
  /** One line per process and Worker, for a hang. */
  describe(): string[] {
    const lines: string[] = [`lock ${this.mutex.holder}`]
    for (let slot = 0; slot < MAX_PROCS; slot++) {
      if (this.proc(slot, P.State) === ProcState.Free) continue
      const fields = ["State", "Pid", "Parent", "Worker", "Kill", "Pending", "Blocked", "Caught", "Job", "Wake", "Suspended", "Critical"] as const
      lines.push(`${slot}: ${fields.map((name) => `${name} ${this.proc(slot, P[name])}`).join(", ")}`)
    }
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      const row = WORKER_BASE + worker * W.WORDS
      if (this.words[row + W.State]) lines.push(`worker ${worker}: state ${this.words[row + W.State]}, wake ${this.words[row + W.Wake]}, doing ${Doing[this.words[row + W.Doing]!]}`)
    }
    lines.push(`disk Worker: doing ${Doing[this.words[G.DiskDoing]!]}`)
    return lines
  }

  // Memory that belongs to a Worker, not to a process

  /**
   * Only the Worker itself writes these words, so they need no lock. They outlive terminate():
   * the browser may take seconds to stop a Worker, and its memory is in use until then.
   */
  setMemory(memories: number, pages: number, dropped: number): void {
    const row = WORKER_BASE + this.worker * W.WORDS
    Atomics.store(this.words, row + W.Memories, memories)
    Atomics.store(this.words, row + W.Pages, pages)
    Atomics.store(this.words, row + W.Dropped, dropped)
  }

  /** What all Workers can reach together, ended ones included until `recover`. */
  memoryHeld(): { memories: number; pages: number } {
    const held = { memories: 0, pages: 0 }
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      const row = WORKER_BASE + worker * W.WORDS
      held.memories += Atomics.load(this.words, row + W.Memories)
      held.pages += Atomics.load(this.words, row + W.Pages)
    }
    return held
  }

  /** Asks all Workers that sleep to give up dead memories, and waits a moment for them. */
  starve(ms: number): void {
    const { words } = this
    Atomics.add(words, G.Starving, 1)
    this.wakeEveryone()
    Atomics.wait(this.never, 0, 0, ms)
    Atomics.sub(words, G.Starving, 1)
  }

  // Death of a Worker

  /**
   * Called by another agent once `worker` has provably stopped. If it held the lock, its half-done
   * change, in these tables or in the store, is undone or finished, and the lock passes to the caller.
   * Then its processes end and everybody looks again, because the dead Worker may have committed a
   * change and not told anyone.
   */
  async recover(worker: number): Promise<{ heldLock: boolean; undone: number }> {
    const { words } = this
    const heldLock = this.inheritLock(worker + 1)
    const undone = heldLock ? this.mend() : 0
    if (!heldLock) await this.lockAsync()
    const row = WORKER_BASE + worker * W.WORDS
    this.set(row + W.State, WorkerState.Dead)
    this.endWorkerProcesses(worker, 0)
    this.retag(QUARANTINE_TAG + worker, 0)
    this.set(row + W.Memories, 0)
    this.set(row + W.Load, 0)
    this.set(row + W.Active, 0)
    this.set(row + W.Spare, 0)
    this.set(row + W.Pages, 0)
    this.set(row + W.Dropped, 0)
    words[G.Deaths]!++
    if (heldLock) words[G.LocksRecovered]!++
    if (undone > 0) words[G.UpdatesUndone]!++
    words[G.WordsUndone]! += Math.max(0, undone)
    this.commit()
    this.wakeEveryone()
    return { heldLock, undone }
  }
  /** Whether the ended `owner` still held the lock, which is ours now. */
  private inheritLock(owner: number): boolean {
    if (this.mutex.holder !== owner) return false
    this.mutex.takeOver()
    return true
  }

  /**
   * Stops `worker` from ever changing the tables again, before anyone calls terminate(). The caller
   * holds the lock, so the Worker is not inside an update now, and it checks the mark after every
   * lock it takes. Nobody has to wait for the browser to stop it. It may still be filling blocks it
   * reserved, which happens without the lock, so those stay out of use until `recover`.
   */
  condemn(worker: number): void {
    this.take()
    this.mutex.retire(worker + 1)
    this.set(WORKER_BASE + worker * W.WORDS + W.State, WorkerState.Dead)
    this.endWorkerProcesses(worker, QUARANTINE_TAG + worker)
    this.commit()
    this.wakeEveryone()
  }

  /** The disk Worker has provably stopped, and `loseDisk` has ended what it was doing. Wake who waits for it. */
  async endDiskWaits(): Promise<void> {
    await this.lockAsync()
    this.wakeWaiters(G.DiskWait)
    this.commit()
  }

  /**
   * For a page that gives up the whole system. Every Worker is marked and woken, so that none sleeps
   * when terminate() comes: Chromium would keep a sleeping one for two seconds. No lock is needed,
   * because an update that is under way is finished first and nobody uses the tables afterwards.
   */
  dismissAll(): void {
    for (let worker = 0; worker < MAX_WORKERS; worker++) this.mutex.retire(worker + 1)
    this.wakeEveryone()
  }

  private endWorkerProcesses(worker: number, blockTag: number): void {
    const { words } = this
    for (let slot = 0; slot < MAX_PROCS; slot++) {
      const row = PROC_BASE + slot * P.WORDS
      if (words[row + P.State] !== ProcState.Running || words[row + P.Worker] !== worker) continue
      this.retag(slot + 1, blockTag)
      this.savepoint()
      this.endLocked(slot, signaled(Signal.KILL))
      this.savepoint()
    }
  }

  private wakeEveryone(): void {
    const { words } = this
    this.mutex.wakeAll()
    for (let slot = 0; slot < MAX_PROCS; slot++) {
      Atomics.add(words, PROC_BASE + slot * P.WORDS + P.Wake, 1)
      if (words[PROC_BASE + slot * P.WORDS + P.Worker] === this.worker) this.onWake?.(slot)
    }
    for (let worker = 0; worker < MAX_WORKERS; worker++) this.wakeWorker(worker)
  }

  // Blocks of shared data: pipe buffers, arguments and fork memory

  private allocate(count: number, tag: number): number {
    const { words } = this
    let run = 0
    for (let block = 0; block < MAX_BLOCKS; block++) {
      run = words[BLOCK_BASE + block] === 0 ? run + 1 : 0
      if (run < count) continue
      const first = block - count + 1
      for (let i = 0; i < count; i++) this.set(BLOCK_BASE + first + i, tag)
      return first
    }
    return NONE
  }

  private free(first: number, count: number): void {
    for (let i = 0; i < count; i++) this.set(BLOCK_BASE + first + i, 0)
  }

  /** Reserves blocks for a job of `slot`. They return with the job, or with the process. */
  reserve(slot: number, bytes: number): number {
    return this.update(() => this.allocate(Math.ceil(bytes / BLOCK_BYTES), slot + 1))
  }

  releaseBlocks(first: number, bytes: number): void {
    this.update(() => this.free(first, Math.ceil(bytes / BLOCK_BYTES)))
  }

  data(block: number, bytes: number): Uint8Array {
    return new Uint8Array(this.shared, DATA_BASE + block * BLOCK_BYTES, bytes)
  }

  // Processes

  private freeSlot(): number {
    const { words } = this
    for (let slot = 0; slot < MAX_PROCS; slot++)
      if (words[PROC_BASE + slot * P.WORDS + P.State] === ProcState.Free) return slot
    return NONE
  }

  /** Fills a free slot. Nobody reads it until its state changes, so only the state is noted for an undo. */
  private claim(slot: number, parent: number, group: number, state: ProcState): number {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const pid = words[G.NextPid]! || FIRST_PID
    this.set(G.NextPid, pid + 1)
    const wake = words[row + P.Wake]!
    words.fill(0, row + 1, row + P.WORDS)
    words[row + P.Wake] = wake
    words[row + P.Pid] = pid
    words[row + P.Parent] = parent
    words[row + P.Group] = group || pid
    words[row + P.Worker] = NONE
    words[row + P.Umask] = 0o22
    this.set(row + P.State, state)
    return pid
  }

  /** The agent that starts the first program and reads its output. */
  createHost(worker: number): number {
    return this.update(() => {
      const slot = this.freeSlot()
      this.claim(slot, NONE, 0, ProcState.Running)
      this.set(PROC_BASE + slot * P.WORDS + P.Worker, worker)
      return slot
    })
  }

  /** The child's table row. It runs in the caller's own Worker until `dispatchJob` moves it. */
  fork(parent: number): number {
    return this.update(() => {
      const { words } = this
      const slot = this.freeSlot()
      if (slot === NONE || this.isAtLimit) return -Errno.AGAIN
      const from = PROC_BASE + parent * P.WORDS
      this.claim(slot, parent, words[from + P.Group]!, ProcState.Running)
      const row = PROC_BASE + slot * P.WORDS
      words[row + P.Worker] = words[from + P.Worker]!
      words[row + P.Umask] = words[from + P.Umask]!
      words[row + P.Blocked] = words[from + P.Blocked]!
      words[row + P.Caught] = words[from + P.Caught]!
      words[row + P.Ignored] = words[from + P.Ignored]!
      words[row + P.Critical] = words[from + P.Critical]!
      words[row + P.NoChildWait] = words[from + P.NoChildWait]!
      words[row + P.Terminal] = words[from + P.Terminal]!
      words[row + P.FileLimit] = words[from + P.FileLimit]!
      words[row + P.FileLimitHard] = words[from + P.FileLimitHard]!
      words[row + P.Uid] = words[from + P.Uid]!
      words[row + P.Gid] = words[from + P.Gid]!
      words[row + P.Cwd] = words[from + P.Cwd]!
      if (words[row + P.Cwd]) this.addRef(words[row + P.Cwd]! - 1)
      for (let fd = 0; fd < ALL_FDS; fd++) {
        const word = words[from + P.Fds + fd]!
        if (word === 0) continue
        words[row + P.Fds + fd] = word
        this.addRef((word & FD_FILE) - 1)
      }
      return slot
    })
  }

  /** The job's blocks go to the process that will run it, whoever reserved them, and end with it. */
  private setJob(slot: number, job: JobRequest): void {
    const row = PROC_BASE + slot * P.WORDS
    const blocks = Math.ceil(job.bytes / BLOCK_BYTES)
    for (let i = 0; i < blocks; i++) this.set(BLOCK_BASE + job.block + i, slot + 1)
    this.set(row + P.Job, job.kind)
    this.set(row + P.JobModule, job.module)
    this.set(row + P.JobBlock, job.block)
    this.set(row + P.JobValue, job.value)
    this.set(row + P.JobBytes, job.bytes)
    this.set(row + P.JobArena, job.arena)
    this.set(row + P.JobFrom, job.from)
  }

  /** Gives `slot` to an idle Worker that has what its job needs. */
  private dispatch(slot: number): boolean {
    const row = PROC_BASE + slot * P.WORDS
    const worker = this.idleWorker(this.words[row + P.JobModule]!, this.words[row + P.Job]!)
    if (worker === NONE) return false
    this.set(WORKER_BASE + worker * W.WORDS + W.State, WorkerState.Busy)
    this.set(row + P.Worker, worker)
    this.set(row + P.State, ProcState.Running)
    this.wakes.push(row + P.Wake)
    return true
  }

  /** The one with the lowest number, so that those added last have the least to do and can go again. */
  private idleWorker(module: number, kind: Job): number {
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      if (worker !== this.worker && this.isIdle(worker, module, kind)) return worker
    }
    return NONE
  }

  /** Whether `worker` is idle and has what such a job needs. Without the lock, so only a hint, like the next one. */
  isIdle(worker: number, module: number, kind: Job): boolean {
    return this.words[WORKER_BASE + worker * W.WORDS + W.State] === WorkerState.Idle && this.knows(module, kind, worker)
  }
  /** The same for any other Worker. */
  hasIdleWorker(module: number, kind: Job): boolean {
    return this.idleWorker(module, kind) !== NONE
  }

  /** The page keeps an eye on this word, and then starts `missingWorkers` up to its limit. */
  demandWorker(): void {
    Atomics.add(this.words, G.Demand, 1)
    Atomics.notify(this.words, G.Demand)
  }

  /**
   * Moves a process of this Worker to an idle one. With none idle it stays, unless `queue` is set: then a Worker
   * that has nothing to do takes it, or one that the page starts.
   */
  dispatchJob(slot: number, job: JobRequest, queue: boolean): boolean {
    return this.update(() => {
      if (!queue && this.idleWorker(job.module, job.kind) === NONE) return false
      this.setJob(slot, job)
      this.set(QUEUE_BASE + slot, clock())
      if (this.dispatch(slot)) return true
      const row = PROC_BASE + slot * P.WORDS
      this.set(row + P.State, ProcState.Ready)
      this.set(row + P.Worker, NONE)
      this.set(G.Queued, this.words[G.Queued]! + 1)
      return true
    })
  }

  /** How many processes are in the queue. Without the lock, so only a hint. */
  get queued(): number {
    return Atomics.load(this.words, G.Queued)
  }
  /** This Worker says that there should be one with nothing to do, for whatever starts next. */
  get needsSpare(): boolean {
    return this.words[WORKER_BASE + this.worker * W.WORDS + W.Spare] === 1
  }
  set needsSpare(needs: boolean) {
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
  /** How many more Workers may come. The page changes it. */
  get room(): number {
    return Atomics.load(this.words, G.Room)
  }
  set room(workers: number) {
    Atomics.store(this.words, G.Room, workers)
  }
  /** How long ago the process in `slot` was sent, in milliseconds. */
  queueTime(slot: number): number {
    // The clock of a computer can be put back. Then the time says nothing, and the process has waited enough.
    return Math.abs((clock() - this.words[QUEUE_BASE + slot]!) | 0)
  }
  /** The same for the one that this Worker would take first, or -1 when there is none. */
  get longestQueueTime(): number {
    const slot = this.queuedJob()
    return slot === NONE ? NONE : this.queueTime(slot)
  }
  /** Whether a busy Worker should take a process from the queue: no other Worker will come soon, and this one has the least to do. */
  get mayShare(): boolean {
    return (this.room === 0 || this.longestQueueTime > PATIENCE_MS) && this.leastActive() >= this.active(this.worker)
  }
  /** Whether a process that leaves this busy Worker could have a better place. Without the lock, so only a hint. */
  isWorthLeaving(module: number, kind: Job): boolean {
    // Its own place in this Worker goes with it.
    return this.room > 0 || this.hasIdleWorker(module, kind) || this.leastActive(module, kind) < this.active(this.worker) - 1
  }
  /** What the least busy of the other Workers has to do. One that has nothing to do yet has just been given something. */
  private leastActive(module = NONE, kind = Job.None): number {
    let least = Infinity
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      if (worker === this.worker || this.words[WORKER_BASE + worker * W.WORDS + W.State] !== WorkerState.Busy) continue
      if (module !== NONE && !this.knows(module, kind, worker)) continue
      least = Math.min(least, Math.max(1, this.active(worker)))
    }
    return least
  }
  private active(worker: number): number {
    return this.words[WORKER_BASE + worker * W.WORDS + W.Active]!
  }
  /** Says how many of this Worker's processes run or could run. */
  setActive(processes: number): void {
    this.words[WORKER_BASE + this.worker * W.WORDS + W.Active] = processes
  }

  /**
   * A process that was given to this Worker and has not started here, or else a queued one if `mayQueue`. It makes the
   * Worker busy in the same step. Otherwise it could be given another one that it finds only after the first has ended.
   */
  nextJob(mayQueue = true): number {
    // Without the lock first, because this is asked often and seldom true.
    if (this.givenJob() === NONE && !(mayQueue && this.queuedJob() !== NONE)) return NONE
    return this.update(() => {
      const given = this.givenJob()
      if (given !== NONE) return given
      const queued = mayQueue ? this.queuedJob() : NONE
      const at = WORKER_BASE + this.worker * W.WORDS + W.State
      const state = this.words[at]
      // One that has not begun would count as idle from then on. And the page marks a Worker before it ends it.
      if (queued === NONE || state === WorkerState.Off || state === WorkerState.Dead) return NONE
      const row = PROC_BASE + queued * P.WORDS
      this.set(row + P.State, ProcState.Running)
      this.set(row + P.Worker, this.worker)
      this.set(G.Queued, this.words[G.Queued]! - 1)
      if (state === WorkerState.Idle) this.set(at, WorkerState.Busy)
      return queued
    })
  }
  private givenJob(): number {
    return this.findJob((row) => this.words[row + P.State] === ProcState.Running && this.words[row + P.Worker] === this.worker)
  }
  /** The one that has waited longest. */
  private queuedJob(): number {
    const { words } = this
    if (words[G.Queued] === 0) return NONE
    let best = NONE
    let longest = -1
    for (let slot = 0; slot < MAX_PROCS; slot++) {
      const row = PROC_BASE + slot * P.WORDS
      if (words[row + P.State] !== ProcState.Ready || !this.knows(words[row + P.JobModule]!, words[row + P.Job]!) || this.queueTime(slot) <= longest) continue
      best = slot
      longest = this.queueTime(slot)
    }
    return best
  }
  private findJob(wanted: (row: number) => boolean): number {
    for (let slot = 0; slot < MAX_PROCS; slot++) {
      const row = PROC_BASE + slot * P.WORDS
      if (this.words[row + P.Job] !== Job.None && wanted(row)) return slot
    }
    return NONE
  }

  /** Says whether other Workers may give this one something to do. Only a hint, so it takes no lock. */
  setIdle(idle: boolean): void {
    const row = WORKER_BASE + this.worker * W.WORDS
    if (idle) this.words[row + W.Used] = Atomics.add(this.words, G.Uses, 1) + 1
    const from = idle ? WorkerState.Busy : WorkerState.Idle
    // A Worker that was told to stop is `Dead`, and stays it.
    Atomics.compareExchange(this.words, row + W.State, from, idle ? WorkerState.Idle : WorkerState.Busy)
  }
  /** The page: only this start of the Worker may touch the tables from now on. 0 is no start at all. */
  allow(worker: number, birth: number): void {
    Atomics.store(this.words, WORKER_BASE + worker * W.WORDS + W.Birth, birth)
  }
  /** The Worker asks this once it has its Web Lock. If the page says no later, it sees that lock taken and waits for it. */
  isAllowed(birth: number): boolean {
    return Atomics.load(this.words, WORKER_BASE + this.worker * W.WORDS + W.Birth) === birth
  }
  /** This Worker is ready for programs, unless it was told to stop while it started. */
  begin(): void {
    Atomics.compareExchange(this.words, WORKER_BASE + this.worker * W.WORDS + W.State, WorkerState.Off, WorkerState.Idle)
  }
  /**
   * The stamp of when `worker` last had something to do, or -1 when it has something now or a process that waits. The page
   * asks, to end those that it does not need any more.
   */
  restingSince(worker: number): number {
    const row = WORKER_BASE + worker * W.WORDS
    const rests = Atomics.load(this.words, row + W.State) === WorkerState.Idle && this.words[row + W.Load] === 0
    return rests ? this.words[row + W.Used]! : NONE
  }
  /** The page: give `worker` nothing any more, if it has still not had anything to do since `stamp`. The page has the lock, and this drops it. */
  retire(worker: number, stamp: number): boolean {
    this.take()
    const rests = this.restingSince(worker) === stamp
    if (rests) this.set(WORKER_BASE + worker * W.WORDS + W.State, WorkerState.Dead)
    this.commit()
    return rests
  }
  setLoad(processes: number): void {
    this.words[WORKER_BASE + this.worker * W.WORDS + W.Load] = processes
  }

  private knows(module: number, kind: Job, worker = this.worker): boolean {
    // A program from a file belongs to one Worker.
    if (module === NONE || module >= 2 * LOW_BITS) return false
    const mask = modulesFor(kind, module)
    return (this.words[WORKER_BASE + worker * W.WORDS + mask]! & (1 << (module % LOW_BITS))) !== 0
  }

  /** This Worker can take jobs of that kind for the module. */
  addModule(module: number, kind: Job): void {
    if (module >= 2 * LOW_BITS) return
    const at = WORKER_BASE + this.worker * W.WORDS + modulesFor(kind, module)
    this.update(() => this.set(at, this.words[at]! | (1 << (module % LOW_BITS))))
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

  /** The job's data has been copied out. */
  finishJob(slot: number): void {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    this.update(() => {
      this.free(words[row + P.JobBlock]!, Math.ceil(words[row + P.JobBytes]! / BLOCK_BYTES))
      this.set(row + P.Job, Job.None)
    })
  }

  /** Drops close-on-exec descriptors and caught signals, as a successful exec does. */
  prepareExec(slot: number): void {
    this.update(() => {
      const row = PROC_BASE + slot * P.WORDS
      for (let fd = 0; fd < ALL_FDS; fd++)
        if (this.words[row + P.Fds + fd]! & FD_CLOEXEC) {
          this.closeLocked(slot, fd)
          this.savepoint()
        }
      this.set(row + P.Caught, 0)
      this.set(row + P.Critical, 0)
      this.set(row + P.Suspended, 0)
    })
  }

  /**
   * Whether a process belongs to a background job. With job control the job has a process group that is not its
   * terminal's foreground group. Without it, POSIX has the shell ignore SIGINT for the job, and `exec` keeps that.
   */
  isBackground(slot: number): boolean {
    const terminal = this.proc(slot, P.Terminal) - 1
    if (terminal >= 0 && this.terminalWord(terminal, T.Foreground) !== this.proc(slot, P.Group)) return true
    return (this.proc(slot, P.Ignored) & bitOf(Signal.INT)) !== 0
  }
  /** Whether no more process can start. */
  get isFull(): boolean {
    return this.freeSlot() === NONE || this.isAtLimit
  }
  private get isAtLimit(): boolean {
    const { words } = this
    const limit = words[G.ProcessLimit]!
    if (limit === 0) return false
    let programs = 0
    for (let slot = 0; slot < MAX_PROCS; slot++) {
      const row = PROC_BASE + slot * P.WORDS
      const state = words[row + P.State]!
      if ((state === ProcState.Running && words[row + P.Worker] !== 0) || state === ProcState.Ready) programs++
    }
    return programs >= limit
  }
  /** Its parent will never ask for it. */
  forgetChild(slot: number): void {
    this.update(() => this.set(PROC_BASE + slot * P.WORDS + P.Parent, NONE))
  }

  end(slot: number, status: number): void {
    if (slot < 0) throw new RangeError(`no process ${slot}`)
    this.update(() => this.endLocked(slot, status))
  }

  private endLocked(slot: number, status: number): void {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    if (words[row + P.State] === ProcState.Ready) this.set(G.Queued, words[G.Queued]! - 1)
    for (let fd = 0; fd < ALL_FDS; fd++) {
      if (!words[row + P.Fds + fd]) continue
      this.closeLocked(slot, fd)
      this.savepoint()
    }
    if (words[row + P.Cwd]) {
      this.dropFile(words[row + P.Cwd]! - 1)
      this.set(row + P.Cwd, 0)
      this.savepoint()
    }
    this.set(row + P.Job, Job.None)
    // Blocks for a job, or reserved for one that was never handed over.
    this.retag(slot + 1, 0)
    this.savepoint()
    this.set(row + P.Status, status)
    for (let other = 0; other < MAX_PROCS; other++) {
      const at = PROC_BASE + other * P.WORDS
      if (words[at + P.State] === ProcState.Free || words[at + P.Parent] !== slot) continue
      this.set(at + P.Parent, NONE)
      if (words[at + P.State] === ProcState.Zombie) this.set(at + P.State, ProcState.Free)
    }
    const parent = words[row + P.Parent]!
    if (parent === NONE) {
      this.set(row + P.State, ProcState.Free)
      return
    }
    const parentRow = PROC_BASE + parent * P.WORDS
    this.set(parentRow + P.ChildPid, words[row + P.Pid]!)
    this.set(parentRow + P.ChildStatus, status)
    this.set(row + P.Worker, NONE)
    const unwanted = words[parentRow + P.NoChildWait] !== 0 || (words[parentRow + P.Ignored]! & bitOf(Signal.CHLD)) !== 0
    this.set(row + P.State, unwanted ? ProcState.Free : ProcState.Zombie)
    this.sendLocked(parent, Signal.CHLD)
    this.wakes.push(parentRow + P.Wake)
  }

  private retag(from: number, to: number): void {
    const { words } = this
    for (let block = 0; block < MAX_BLOCKS; block++) if (words[BLOCK_BASE + block] === from) this.set(BLOCK_BASE + block, to)
  }

  /** Collects a child: writes [pid, status] into `out`, or zeros when there is none yet. */
  wait(slot: number, which: WaitFor, id: number, hang: boolean, out: Int32Array, keep = false): number {
    return this.update(() => {
      const { words } = this
      const group = id || words[PROC_BASE + slot * P.WORDS + P.Group]!
      let children = 0
      for (let other = 0; other < MAX_PROCS; other++) {
        const row = PROC_BASE + other * P.WORDS
        const state = words[row + P.State]!
        if (state === ProcState.Free || words[row + P.Parent] !== slot) continue
        if (which === WaitFor.Pid && words[row + P.Pid] !== id) continue
        if (which === WaitFor.Group && words[row + P.Group] !== group) continue
        children++
        if (state !== ProcState.Zombie) continue
        out[0] = words[row + P.Pid]!
        out[1] = words[row + P.Status]!
        if (!keep) this.set(row + P.State, ProcState.Free)
        return 0
      }
      if (children === 0) return -Errno.CHILD
      out[0] = 0
      out[1] = 0
      if (!hang) return 0
      return this.block(slot)
    })
  }

  // Signals

  /** A fatal signal only marks the process. Its own Worker ends it at the next check. */
  private sendLocked(slot: number, signal: number): void {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    if (words[row + P.State] === ProcState.Zombie) return
    const bit = bitOf(signal)
    const caught = (words[row + P.Caught]! & bit) !== 0
    const blocked = (words[row + P.Blocked]! & bit) !== 0 && signal !== Signal.KILL
    const dropped = ((words[row + P.Ignored]! | (caught ? 0 : DISCARDED)) & bit) !== 0
    if (dropped && !blocked) return
    this.wakes.push(row + P.Wake)
    if (signal === Signal.KILL || (!caught && !blocked && words[row + P.Critical] === 0)) this.set(row + P.Kill, signal)
    else {
      this.set(row + P.Pending, words[row + P.Pending]! | bit)
      // A process changes its own mask without the lock, and then looks at what waits. One of us sees the other.
      Atomics.or(words, row + P.Pending, 0)
      this.settle(row)
    }
  }

  /** After a change of mask or disposition, a pending signal may now be fatal. */
  private settle(row: number): void {
    const { words } = this
    const free = words[row + P.Pending]! & ~Atomics.load(words, row + P.Blocked) & ~words[row + P.Caught]!
    if (free === 0 || words[row + P.Critical]! > 0) return
    this.set(row + P.Pending, words[row + P.Pending]! & ~free)
    const fatal = free & ~words[row + P.Ignored]! & ~DISCARDED
    if (fatal !== 0) this.set(row + P.Kill, lowest(fatal))
  }

  kill(pid: number, signal: number): number {
    return this.update(() => {
      const { words } = this
      for (let slot = 0; slot < MAX_PROCS; slot++) {
        const row = PROC_BASE + slot * P.WORDS
        if (words[row + P.State] === ProcState.Free || words[row + P.Pid] !== pid) continue
        if (signal > 0) this.sendLocked(slot, signal)
        return 0
      }
      return -Errno.SRCH
    })
  }

  killGroup(group: number, signal: number): number {
    return this.update(() => {
      const { words } = this
      let found = false
      for (let slot = 0; slot < MAX_PROCS; slot++) {
        const row = PROC_BASE + slot * P.WORDS
        if (words[row + P.State] === ProcState.Free || words[row + P.Group] !== group) continue
        found = true
        if (signal > 0) this.sendLocked(slot, signal)
      }
      return found ? 0 : -Errno.SRCH
    })
  }

  dispose(slot: number, signal: number, how: Disposition, noChildWait: boolean): number {
    const bit = bitOf(signal)
    if (signal < 1 || signal > MAX_SIGNAL || bit & UNCATCHABLE) return -Errno.INVAL
    const row = PROC_BASE + slot * P.WORDS
    this.update(() => {
      const { words } = this
      this.set(row + P.Caught, how === Disposition.Handle ? words[row + P.Caught]! | bit : words[row + P.Caught]! & ~bit)
      this.set(row + P.Ignored, how === Disposition.Ignore ? words[row + P.Ignored]! | bit : words[row + P.Ignored]! & ~bit)
      if (signal === Signal.CHLD) this.set(row + P.NoChildWait, noChildWait ? 1 : 0)
      this.settle(row)
    })
    return 0
  }

  disposition(slot: number, signal: number): Disposition {
    if (this.proc(slot, P.Caught) & bitOf(signal)) return Disposition.Handle
    return this.proc(slot, P.Ignored) & bitOf(signal) ? Disposition.Ignore : Disposition.Default
  }

  /** Signals are deferred while the depth is above zero. */
  critical(slot: number, change: 1 | -1): void {
    const row = PROC_BASE + slot * P.WORDS
    this.update(() => {
      this.set(row + P.Critical, Math.max(0, this.words[row + P.Critical]! + change))
      if (change < 0) this.settle(row)
    })
  }

  /**
   * Libc's dispatcher runs with signals deferred, so that a second one cannot come between the choice of a handler
   * and its mask. Libc ends that itself just before it calls the handler, but not when it found nothing to run.
   */
  endDispatch(slot: number): void {
    if (this.proc(slot, P.Critical) > 0) this.critical(slot, -1)
  }

  changeMask(slot: number, how: MaskChange, set: number): void {
    const row = PROC_BASE + slot * P.WORDS
    this.update(() => {
      const old = this.words[row + P.Blocked]!
      let next = set
      if (how === MaskChange.Block) next = old | set
      if (how === MaskChange.Unblock) next = old & ~set
      this.set(row + P.Blocked, next & ~UNCATCHABLE)
      this.settle(row)
    })
  }

  /** Puts `set` in place of the mask until `endSuspend`, and answers WOULD_BLOCK. */
  suspend(slot: number, set: number | undefined): number {
    const row = PROC_BASE + slot * P.WORDS
    return this.update(() => {
      const { words } = this
      if (words[row + P.Suspended]) return this.block(slot)
      this.set(row + P.Suspended, 1)
      this.set(row + P.SavedMask, words[row + P.Blocked]!)
      if (set !== undefined) this.set(row + P.Blocked, set & ~UNCATCHABLE)
      this.settle(row)
      return this.block(slot)
    })
  }

  endSuspend(slot: number): void {
    const row = PROC_BASE + slot * P.WORDS
    this.update(() => {
      if (!this.words[row + P.Suspended]) return
      this.set(row + P.Suspended, 0)
      this.set(row + P.Blocked, this.words[row + P.SavedMask]!)
      this.settle(row)
    })
  }

  /** A handler is due. */
  deliverable(slot: number): boolean {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const pending = Atomics.load(words, row + P.Pending)
    return pending !== 0 && (pending & words[row + P.Caught]! & ~words[row + P.Blocked]!) !== 0 && words[row + P.Critical] === 0
  }

  /** Takes the next signal whose handler is due, or answers 0. */
  claimSignal(slot: number): number {
    const row = PROC_BASE + slot * P.WORDS
    return this.update(() => {
      const { words } = this
      const due = words[row + P.Pending]! & words[row + P.Caught]! & ~words[row + P.Blocked]!
      if (due === 0) return 0
      const signal = lowest(due)
      this.set(row + P.Pending, words[row + P.Pending]! & ~bitOf(signal))
      return signal
    })
  }

  // Waiting

  /** For a wait that only time or a signal ends. */
  blockUntil(slot: number): number {
    return this.block(slot)
  }

  private block(slot: number): number {
    this.parkedAt = Atomics.load(this.words, PROC_BASE + slot * P.WORDS + P.Wake)
    return WOULD_BLOCK
  }

  /**
   * With `napMs` a long sleep is cut into naps with a small allocation after each, which gives the
   * engine a moment to stop this Worker for a collection that others wait for.
   */
  /** A small allocation, where JavaScriptCore stops for a collection that waits for this Worker. */
  breathe(): void {
    this.afterNap = new ArrayBuffer(NAP_BYTES)
  }

  /** Counts every wake-up for this Worker. */
  get workerWake(): number {
    return Atomics.load(this.words, WORKER_BASE + this.worker * W.WORDS + W.Wake)
  }
  get workerWakeAt(): number {
    return WORKER_BASE + this.worker * W.WORDS + W.Wake
  }

  /** Gives up dead memories when another Worker cannot get one. */
  helpStarving(): void {
    if (Atomics.load(this.words, G.Starving) > 0) this.onStarving?.()
  }
  /** Stops this Worker until its wake word is no longer `seen`. */
  sleep(seen: number, limitMs: number): void {
    const { words, workerWakeAt, napMs } = this
    this.helpStarving()
    const before = this.doing(Doing.Sleep)
    if (napMs === 0) {
      Atomics.wait(words, workerWakeAt, seen, limitMs)
      return void this.doing(before)
    }
    const end = performance.now() + limitMs
    for (let left = limitMs; left > 0; left = end - performance.now()) {
      if (Atomics.wait(words, workerWakeAt, seen, Math.min(napMs, left)) !== "timed-out") break
      this.breathe()
    }
    this.doing(before)
  }

  /** `slot` waits until the disk Worker has answered somebody. */
  waitForDisk(slot: number): number {
    return this.update(() => this.waitOn(slot, G.DiskWait))
  }
  /** The disk Worker has answered. */
  wakeDiskWaiters(): void {
    for (let i = 0; i < MASK_WORDS; i++) if (Atomics.load(this.words, G.DiskWait + i) !== 0) return this.update(() => this.wakeWaiters(G.DiskWait))
  }

  /** The row of a process, or NONE. */
  find(pid: number): number {
    for (let slot = 0; slot < MAX_PROCS; slot++)
      if (this.proc(slot, P.State) !== ProcState.Free && this.proc(slot, P.Pid) === pid) return slot
    return NONE
  }

  proc(slot: number, field: P): number {
    return Atomics.load(this.words, PROC_BASE + slot * P.WORDS + field)
  }

  setProc(slot: number, field: P, value: number): void {
    this.update(() => this.set(PROC_BASE + slot * P.WORDS + field, value))
  }

  // Descriptors

  private addRef(file: number): void {
    const at = FILE_BASE + file * F.WORDS + F.Refs
    this.set(at, this.words[at]! + 1)
  }

  /** A free row, or NONE. Looking starts at a hint, which every successful change of these rows moves. */
  private freeFile(): number {
    const { words } = this
    const hint = words[G.FileHint]!
    for (let i = 0; i < MAX_FILES; i++) {
      const file = (hint + i) % MAX_FILES
      if (words[FILE_BASE + file * F.WORDS + F.Kind] === FileKind.Free) return file
    }
    return NONE
  }
  /** Fills a free row that nobody refers to yet. Only its kind is noted for an undo. */
  private fillFile(file: number, kind: FileKind, object: number, aux: number, flags: number): void {
    const { words } = this
    const row = FILE_BASE + file * F.WORDS
    words[row + F.Refs] = 0
    words[row + F.Flags] = flags
    words[row + F.Object] = object
    words[row + F.Aux] = aux
    this.set(row + F.Kind, kind)
    words[G.FileHint] = (file + 1) % MAX_FILES
  }
  private newFile(kind: FileKind, object: number, flags: number): number {
    const file = this.freeFile()
    if (file !== NONE) this.fillFile(file, kind, object, 0, flags)
    return file
  }

  private fdLimit(slot: number): number {
    return Math.min(ALL_FDS, this.words[PROC_BASE + slot * P.WORDS + P.FileLimit]! || ALL_FDS)
  }

  private freeFd(slot: number, from: number): number {
    const base = PROC_BASE + slot * P.WORDS + P.Fds
    const limit = this.fdLimit(slot)
    for (let fd = from; fd < limit; fd++) if (!this.words[base + fd]) return fd
    return NONE
  }
  private bind(slot: number, from: number, file: number, flags: number): number {
    const fd = this.freeFd(slot, from)
    if (fd === NONE) return -Errno.MFILE
    this.set(PROC_BASE + slot * P.WORDS + P.Fds + fd, (file + 1) | flags)
    this.addRef(file)
    return fd
  }

  /** The description behind a descriptor, or -1. */
  file(slot: number, fd: number): number {
    if (fd < 0 || fd >= ALL_FDS) return NONE
    return (this.words[PROC_BASE + slot * P.WORDS + P.Fds + fd]! & FD_FILE) - 1
  }

  fdWord(slot: number, fd: number): number {
    if (fd < 0 || fd >= ALL_FDS) return 0
    return this.words[PROC_BASE + slot * P.WORDS + P.Fds + fd]!
  }

  fileWord(file: number, field: F): number {
    return this.words[FILE_BASE + file * F.WORDS + field]!
  }

  setFileWord(file: number, field: F, value: number): void {
    this.update(() => this.set(FILE_BASE + file * F.WORDS + field, value))
  }

  /** Inside a change of the store that opens a file: 0 when there is a descriptor and a row for it, or -errno. */
  roomToOpen(slot: number): number {
    this.nextFd = this.freeFd(slot, 0)
    if (this.nextFd === NONE) return -Errno.MFILE
    this.nextFile = this.freeFile()
    return this.nextFile === NONE ? -Errno.NFILE : 0
  }
  /** The row that `roomToOpen` found. */
  get openingRow(): number {
    return this.nextFile
  }
  /** The same change: the file is open, with one descriptor. */
  attach(slot: number, kind: FileKind, handle: number, aux: number, flags: number, fdFlags: number): number {
    const { nextFd, nextFile } = this
    this.fillFile(nextFile, kind, handle, aux, flags)
    this.addRef(nextFile)
    this.set(PROC_BASE + slot * P.WORDS + P.Fds + nextFd, (nextFile + 1) | fdFlags)
    return nextFd
  }
  /** The same for a directory that `slot` works in from now on, which needs no descriptor. */
  roomToWork(): number {
    this.nextFile = this.freeFile()
    return this.nextFile === NONE ? -Errno.NFILE : 0
  }
  attachCwd(slot: number, handle: number): number {
    const { nextFile } = this
    this.fillFile(nextFile, FileKind.Directory, handle, 0, Access.Read << FILE_ACCESS)
    this.addRef(nextFile)
    const at = PROC_BASE + slot * P.WORDS + P.Cwd
    const old = this.words[at]!
    this.set(at, nextFile + 1)
    if (old) this.dropFile(old - 1)
    return 0
  }
  /** An image file that was opened for writing has bytes of its own now. */
  becomeRegular(file: number): void {
    this.update(() => {
      this.set(FILE_BASE + file * F.WORDS + F.Kind, FileKind.Regular)
      this.set(FILE_BASE + file * F.WORDS + F.Aux, 0)
    })
  }

  dup(slot: number, fd: number, target: number, exact: boolean, cloexec: boolean): number {
    return this.update(() => {
      const file = this.file(slot, fd)
      if (file < 0) return -Errno.BADF
      const flags = cloexec ? FD_CLOEXEC : 0
      if (target < 0 || target >= this.fdLimit(slot)) return exact ? -Errno.BADF : -Errno.INVAL
      if (!exact) return this.bind(slot, target, file, flags)
      if (target === fd) return -Errno.INVAL
      this.addRef(file)
      const at = PROC_BASE + slot * P.WORDS + P.Fds + target
      if (this.words[at]) this.closeLocked(slot, target)
      this.set(at, (file + 1) | flags)
      return target
    })
  }

  setCloexec(slot: number, fd: number, on: boolean): number {
    return this.update(() => {
      const at = PROC_BASE + slot * P.WORDS + P.Fds + fd
      const word = this.words[at]!
      if (!word) return -Errno.BADF
      if (word & FD_PREOPEN) return 0
      this.set(at, on ? word | FD_CLOEXEC : word & ~FD_CLOEXEC)
      return 0
    })
  }

  close(slot: number, fd: number): number {
    return this.update(() => {
      if (this.file(slot, fd) < 0) return -Errno.BADF
      this.closeLocked(slot, fd)
      return 0
    })
  }

  private closeLocked(slot: number, fd: number): void {
    const at = PROC_BASE + slot * P.WORDS + P.Fds + fd
    const file = (this.words[at]! & FD_FILE) - 1
    this.set(at, 0)
    this.dropFile(file)
  }

  private dropFile(file: number): void {
    const { words } = this
    const row = FILE_BASE + file * F.WORDS
    const refs = words[row + F.Refs]! - 1
    this.set(row + F.Refs, refs)
    if (refs > 0) return
    const kind: FileKind = words[row + F.Kind]!
    this.set(row + F.Kind, FileKind.Free)
    words[G.FileHint] = file
    if (isStored(kind)) this.handles!.release(words[row + F.Object]!)
    if (kind === FileKind.PipeRead || kind === FileKind.PipeWrite) this.closeEnd(words[row + F.Object]!, kind)
  }

  // Pipes

  pipe(slot: number, cloexec: boolean): readonly [number, number] | number {
    return this.update(() => {
      const { words } = this
      for (let pipe = 0; pipe < MAX_PIPES; pipe++) {
        const row = PIPE_BASE + pipe * I.WORDS
        if (words[row + I.State]) continue
        const block = this.allocate(this.pipeBlocks, PIPE_TAG + pipe)
        if (block === NONE) return -Errno.MFILE
        words.fill(0, row + 1, row + I.WORDS)
        words[row + I.Block] = block
        words[row + I.Bytes] = this.pipeBlocks * BLOCK_BYTES
        words[row + I.Readers] = 1
        words[row + I.Writers] = 1
        this.set(row + I.State, 1)
        const flags = cloexec ? FD_CLOEXEC : 0
        const ends = [this.newFile(FileKind.PipeRead, pipe, Access.Read << FILE_ACCESS), this.newFile(FileKind.PipeWrite, pipe, Access.Write << FILE_ACCESS)]
        const read = ends.includes(NONE) ? -Errno.NFILE : this.bind(slot, 0, ends[0]!, flags)
        const write = read < 0 ? read : this.bind(slot, 0, ends[1]!, flags)
        if (write >= 0) return [read, write] as const
        // Take everything back.
        this.undoAll()
        return write
      }
      return -Errno.MFILE
    })
  }

  private closeEnd(pipe: number, kind: FileKind): void {
    const { words } = this
    const row = PIPE_BASE + pipe * I.WORDS
    const at = row + (kind === FileKind.PipeRead ? I.Readers : I.Writers)
    this.set(at, words[at]! - 1)
    if (words[at]! > 0) return
    this.wakeWaiters(row + (kind === FileKind.PipeRead ? I.WriteWait : I.ReadWait))
    if (words[row + I.Readers]! + words[row + I.Writers]! > 0) return
    this.free(words[row + I.Block]!, words[row + I.Bytes]! / BLOCK_BYTES)
    this.set(row + I.State, 0)
  }

  private wakeWaiters(at: number): void {
    for (let part = 0; part < MASK_WORDS; part++) {
      let mask = this.words[at + part]!
      if (mask === 0) continue
      this.set(at + part, 0)
      while (mask !== 0) {
        const bit = 31 - Math.clz32(mask)
        mask &= ~(1 << bit)
        this.wakes.push(PROC_BASE + (part * LOW_BITS + bit) * P.WORDS + P.Wake)
      }
    }
  }

  private waitOn(slot: number, at: number): number {
    const word = at + (slot >>> 5)
    this.set(word, this.words[word]! | (1 << (slot % LOW_BITS)))
    return this.block(slot)
  }

  /** Sets `revents` of each entry and counts the ready ones, or answers WOULD_BLOCK if there are none. */
  poll(slot: number, entries: readonly PollRequest[], now: boolean): number {
    return this.update(() => {
      let ready = 0
      for (const entry of entries) {
        entry.revents = this.readiness(this.file(slot, entry.fd), entry.want)
        if (entry.revents !== 0) ready++
      }
      if (ready > 0 || now) return ready
      for (const { fd } of entries) this.watch(slot, this.file(slot, fd))
      return this.block(slot)
    })
  }

  private readiness(file: number, want: number): number {
    if (file < 0) return Ready.Invalid
    const read = want & Access.Read ? Ready.In : 0
    const write = want & Access.Write ? Ready.Out : 0
    const kind: FileKind = this.fileWord(file, F.Kind)
    if (kind === FileKind.Terminal) return write | (this.held(this.terminalWord(this.fileWord(file, F.Object), T.Input)) > 0 ? read : 0)
    if (kind !== FileKind.PipeRead && kind !== FileKind.PipeWrite) return read | write
    const { words } = this
    const pipe = this.fileWord(file, F.Object)
    const row = PIPE_BASE + pipe * I.WORDS
    if (kind === FileKind.PipeRead) return (this.held(pipe) > 0 ? read : 0) | (words[row + I.Writers] === 0 ? Ready.Hup : 0)
    return (words[row + I.Bytes]! - this.held(pipe) >= PIPE_BUF ? write : 0) | (words[row + I.Readers] === 0 ? Ready.Err : 0)
  }

  /** Bytes in a pipe. */
  held(pipe: number): number {
    const row = PIPE_BASE + pipe * I.WORDS
    return (this.words[row + I.Head]! - this.words[row + I.Tail]!) | 0
  }

  private watch(slot: number, file: number): void {
    if (file < 0) return
    const kind: FileKind = this.fileWord(file, F.Kind)
    const object = this.fileWord(file, F.Object)
    if (kind === FileKind.Terminal) this.waitOn(slot, PIPE_BASE + this.terminalWord(object, T.Input) * I.WORDS + I.ReadWait)
    if (kind === FileKind.PipeRead) this.waitOn(slot, PIPE_BASE + object * I.WORDS + I.ReadWait)
    if (kind === FileKind.PipeWrite) this.waitForRoom(slot, PIPE_BASE + object * I.WORDS, PIPE_BUF)
  }
  /**
   * Waits until a pipe has room for `bytes`. Linux and FreeBSD wake writers a page at a time, so that a reader of
   * single bytes does not wake a large writer for each. Their small writers wait longer than they must.
   */
  private waitForRoom(slot: number, row: number, bytes: number): number {
    const need = this.words[row + I.Need]!
    if (need === 0 || bytes < need) this.set(row + I.Need, bytes)
    return this.waitOn(slot, row + I.WriteWait)
  }

  // Terminals

  /** A terminal between two pipes. `slot` keeps the other ends. */
  createTerminal(input: number, output: number, rows: number, columns: number): number {
    return this.update(() => {
      const { words } = this
      for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
        const row = TERMINAL_BASE + terminal * T.WORDS
        if (words[row + T.State]) continue
        words.fill(0, row + 1, row + T.WORDS)
        words[row + T.Input] = input
        words[row + T.Output] = output
        words[row + T.Rows] = rows
        words[row + T.Columns] = columns
        this.set(row + T.State, 1)
        return terminal
      }
      return -Errno.MFILE
    })
  }
  freeTerminal(terminal: number): void {
    this.update(() => this.set(TERMINAL_BASE + terminal * T.WORDS + T.State, 0))
  }
  terminalWord(terminal: number, field: T): number {
    return Atomics.load(this.words, TERMINAL_BASE + terminal * T.WORDS + field)
  }
  setTerminalWord(terminal: number, field: T, value: number): void {
    Atomics.store(this.words, TERMINAL_BASE + terminal * T.WORDS + field, value)
  }
  /** The bytes of `struct termios`. */
  termios(terminal: number): Uint8Array {
    return new Uint8Array(this.shared, (TERMINAL_BASE + terminal * T.WORDS + T.Termios) * Int32Array.BYTES_PER_ELEMENT, TERMIOS_WORDS * Int32Array.BYTES_PER_ELEMENT)
  }
  openTerminal(slot: number, terminal: number, fdFlags: number, flags: number): number {
    return this.update(() => {
      const file = this.newFile(FileKind.Terminal, terminal, flags)
      if (file === NONE) return -Errno.NFILE
      const fd = this.bind(slot, 0, file, fdFlags)
      if (fd < 0) this.undoAll()
      return fd
    })
  }

  /** Copies up to `length` bytes into `target`. Zero is end of file. */
  readPipe(slot: number, pipe: number, nonblocking: boolean, target: Uint8Array): number {
    return this.update(() => {
      const { words, bytes } = this
      const { length } = target
      const row = PIPE_BASE + pipe * I.WORDS
      const size = words[row + I.Bytes]!
      const tail = words[row + I.Tail]!
      const held = (words[row + I.Head]! - tail) | 0
      if (held === 0) {
        if (words[row + I.Writers] === 0) return 0
        return nonblocking ? -Errno.AGAIN : this.waitOn(slot, row + I.ReadWait)
      }
      const count = Math.min(held, length)
      const base = DATA_BASE + words[row + I.Block]! * BLOCK_BYTES
      const from = tail & (size - 1)
      const first = Math.min(count, size - from)
      target.set(bytes.subarray(base + from, base + from + first))
      if (first < count) target.set(bytes.subarray(base, base + count - first), first)
      this.set(row + I.Tail, (tail + count) | 0)
      const need = words[row + I.Need]!
      if (need !== 0 && size - held + count >= need) {
        this.set(row + I.Need, 0)
        this.wakeWaiters(row + I.WriteWait)
      }
      return count
    })
  }

  /** Writes what fits. A write of up to PIPE_BUF bytes goes in whole or not at all. */
  writePipe(slot: number, pipe: number, nonblocking: boolean, source: Uint8Array): number {
    return this.update(() => {
      const { words, bytes } = this
      const { length } = source
      const row = PIPE_BASE + pipe * I.WORDS
      if (words[row + I.Readers] === 0) return -Errno.PIPE
      const size = words[row + I.Bytes]!
      const head = words[row + I.Head]!
      const room = size - ((head - words[row + I.Tail]!) | 0)
      if (room === 0 || (length <= PIPE_BUF && room < length))
        return nonblocking ? -Errno.AGAIN : this.waitForRoom(slot, row, Math.min(length, PIPE_BUF))
      const count = Math.min(room, length)
      const base = DATA_BASE + words[row + I.Block]! * BLOCK_BYTES
      const to = head & (size - 1)
      const first = Math.min(count, size - to)
      bytes.set(first < length ? source.subarray(0, first) : source, base + to)
      if (first < count) bytes.set(source.subarray(first, count), base)
      this.set(row + I.Head, (head + count) | 0)
      this.wakeWaiters(row + I.ReadWait)
      return count
    })
  }

  // Checks for the tests

  /** Checks the tables while others keep working: under the lock no update is half done. */
  async auditLive(): Promise<string[]> {
    await this.lockAsync()
    const wrong = this.audit(true)
    this.mutex.drop()
    return wrong
  }

  /** The same for an agent that may sleep. */
  auditNow(): string[] {
    this.take()
    const wrong = this.audit(true)
    this.mutex.drop()
    return wrong
  }

  /** Makes a dead Worker's number usable again. */
  async revive(worker: number): Promise<void> {
    await this.lockAsync()
    const row = WORKER_BASE + worker * W.WORDS
    this.set(row + W.State, WorkerState.Off)
    this.set(row + W.ModulesLow, 0)
    this.set(row + W.ModulesHigh, 0)
    this.set(row + W.ForksLow, 0)
    this.set(row + W.ForksHigh, 0)
    this.mutex.admit(worker + 1)
    this.commit()
  }

  /** Every count recomputed from what refers to it. Unlocked, call it only on a quiet kernel. */
  audit(locked = false): string[] {
    const { words } = this
    const wrong: string[] = []
    const refs = new Int32Array(MAX_FILES)
    const live = (slot: number) => words[PROC_BASE + slot * P.WORDS + P.State] !== ProcState.Free
    for (let slot = 0; slot < MAX_PROCS; slot++) {
      if (!live(slot)) continue
      for (let fd = 0; fd < ALL_FDS; fd++) if (this.file(slot, fd) >= 0) refs[this.file(slot, fd)]!++
      if (words[PROC_BASE + slot * P.WORDS + P.Cwd]) refs[words[PROC_BASE + slot * P.WORDS + P.Cwd]! - 1]!++
    }
    const readers = new Int32Array(MAX_PIPES)
    const writers = new Int32Array(MAX_PIPES)
    for (let file = 0; file < MAX_FILES; file++) {
      const kind = this.fileWord(file, F.Kind)
      const expected = kind === FileKind.Free ? 0 : this.fileWord(file, F.Refs)
      if (refs[file] !== expected) wrong.push(`file ${file}: ${expected} refs noted, ${refs[file]} held`)
      if (kind === FileKind.PipeRead) readers[this.fileWord(file, F.Object)]!++
      if (kind === FileKind.PipeWrite) writers[this.fileWord(file, F.Object)]!++
    }
    const owned = new Int32Array(MAX_BLOCKS)
    for (let pipe = 0; pipe < MAX_PIPES; pipe++) {
      const row = PIPE_BASE + pipe * I.WORDS
      if (!words[row + I.State]) {
        if (readers[pipe]! + writers[pipe]! > 0) wrong.push(`pipe ${pipe} is free but has open ends`)
        continue
      }
      const block = words[row + I.Block]!
      owned.fill(PIPE_TAG + pipe, block, block + words[row + I.Bytes]! / BLOCK_BYTES)
      if (words[row + I.Readers] !== readers[pipe] || words[row + I.Writers] !== writers[pipe])
        wrong.push(`pipe ${pipe}: ${words[row + I.Readers]}/${words[row + I.Writers]} noted, ${readers[pipe]}/${writers[pipe]} held`)
    }
    for (let block = 0; block < MAX_BLOCKS; block++) {
      const tag = words[BLOCK_BASE + block]!
      if (tag >= QUARANTINE_TAG) {
        if (words[WORKER_BASE + (tag - QUARANTINE_TAG) * W.WORDS + W.State] !== WorkerState.Dead) wrong.push(`block ${block} kept for a live Worker`)
        continue
      }
      if (tag > 0 && tag <= MAX_PROCS) {
        if (!live(tag - 1)) wrong.push(`block ${block} belongs to a process that is gone`)
        continue
      }
      if (tag !== owned[block]) wrong.push(`block ${block}: tag ${tag}, expected ${owned[block]}`)
    }
    let queued = 0
    for (let slot = 0; slot < MAX_PROCS; slot++) if (this.proc(slot, P.State) === ProcState.Ready) queued++
    if (queued !== words[G.Queued]) wrong.push(`${words[G.Queued]} processes in the queue noted, ${queued} there`)
    if (words[this.count]) wrong.push(`${words[this.count]} words left in the undo log`)
    if (this.mutex.holder && !locked) wrong.push(`lock held: ${this.mutex.holder}`)
    return wrong
  }

  counts(): { processes: number; files: number; pipes: number; blocks: number } {
    const { words } = this
    const count = (base: number, stride: number, total: number) => {
      let used = 0
      for (let i = 0; i < total; i++) if (words[base + i * stride]) used++
      return used
    }
    return {
      processes: count(PROC_BASE + P.State, P.WORDS, MAX_PROCS),
      files: count(FILE_BASE + F.Kind, F.WORDS, MAX_FILES),
      pipes: count(PIPE_BASE + I.State, I.WORDS, MAX_PIPES),
      blocks: count(BLOCK_BASE, 1, MAX_BLOCKS),
    }
  }
}

export { exited }
