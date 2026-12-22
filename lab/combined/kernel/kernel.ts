// The kernel's tables and the operations on them. Every Worker runs this code on the same shared
// words. One lock guards all of it, and the file store too. Every change to a live word is first noted in the
// undo log, so a Worker that dies or throws halfway leaves enough behind to undo its update.
import { Head, type Layout, UNDO_PAIRS } from "../../files/src/shared/layout.ts"
import { SharedLock } from "../../files/src/shared/lock.ts"
import { settle } from "../../files/src/shared/undo.ts"
import { modules } from "../modules.ts"
import { CONTINUED, SENT, stoppedBy } from "./child-status.ts"
import { leaveGroups, release, resume, STOPS, setpgid, setsid, signalGroup, stop } from "./jobs.ts"
import {
  Access,
  BLOCK_BASE,
  BLOCK_BYTES,
  ChildNews,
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
  FIRST_ADDED_KIND,
  G,
  I,
  isStored,
  Job,
  KEPT_BLOCKS,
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
  PROC_BASE,
  ProcState,
  RING_BASE,
  Signal,
  signaled,
  SMALL_PIPE_BYTES,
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
const NAP_BYTES = 1024
/** Block tags: 0 is free, then one per process, one per pipe, one per Worker that may still write. */
const PIPE_TAG = MAX_PROCS + 1
const QUARANTINE_TAG = PIPE_TAG + MAX_PIPES
/** For blocks of modules beside the kernel, which check them themselves. */
export const MODULE_TAG = QUARANTINE_TAG + MAX_WORKERS
const NONBLOCK = 4
const lowest = (mask: number) => 31 - Math.clz32(mask & -mask)

const bitOf = (signal: number) => 1 << signal
const UNCATCHABLE = bitOf(Signal.KILL) | bitOf(Signal.STOP)
/** Signals without effect unless handled. */
const DISCARDED = [Signal.CHLD, Signal.CONT, Signal.URG, Signal.WINCH]
  .reduce((mask, signal) => mask | bitOf(signal), 0)
/** Mistakes of the program itself. */
const FAULTS = [Signal.ILL, Signal.TRAP, Signal.BUS, Signal.FPE, Signal.SEGV, Signal.SYS]
  .reduce((mask, signal) => mask | bitOf(signal), 0)
/** Of several signals that would end a process, the one it takes first, as on Linux. */
const takenFirst = (mask: number) => lowest(mask & bitOf(Signal.KILL) || mask & FAULTS || mask)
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
/** What `wait` tells about them. */
export enum WaitEvent {
  Ended = 1,
  Stopped = 2,
  Continued = 4,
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
  /** The other side sends no more. Only those who ask with `WANT_END` are told. */
  End = 0x2000,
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
  /** The file behind a handle. */
  inodeOf(handle: number): number
  /** The change is made. Free what nothing names or holds any more. The lock stays. */
  settle(): void
  /** Undo or finish what the holder of the lock left half done, in any table. Returns how many words, or minus those of a finished change. */
  mend(): number
}
/** A kind of open file that a module beside the kernel looks after. The lock is held in all of these. */
export interface FileType {
  /** `poll` bits that hold now, of those that `want` asks for, and the ones that are always told. */
  readiness(file: number, want: number, slot: number): number
  /** Calls `on` with every list that is woken when `readiness` may have changed. */
  watch(file: number, want: number, on: (list: number) => void): void
  /** The last descriptor is closed. */
  closed(file: number): void
  /** For kinds that have a name in the file store: the handle there. The kernel gives it back when the file is closed. */
  handleOf?(file: number): number
}
/** Locks on files, for a kernel that has them. It hears about closing only while there are any. The lock is held. */
export interface DescriptorLocks {
  /** A process has closed one of its descriptors of this file. */
  descriptorClosed(slot: number, file: number, inode: number): void
  /** The last descriptor is closed. */
  closed(file: number, inode: number): void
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
  locks: DescriptorLocks | undefined
  /** Kinds of files that modules beside the kernel look after, from `FIRST_ADDED_KIND` on. */
  readonly types: (FileType | undefined)[] = []
  /** Something happened that lasting watches on this list are for, and a file with such watches is closed. The lock is held. */
  onWatched: ((list: number) => void) | undefined
  onWatchedClosed: ((file: number) => void) | undefined
  /** An open file has other lists than when the watches were made, such as a socket that has just connected. */
  onMoved: ((file: number) => void) | undefined
  /** The earliest moment at which one of the files that were asked for is ready by itself, as `sharedNow` counts. */
  soonest = Infinity
  /** Adds the ends of pipes that modules hold, for the check of the tables. */
  onAudit: ((readers: Int32Array, writers: Int32Array) => void) | undefined
  /** An update of an ended Worker was taken back. What follows from the tables has to be worked out again. The lock is held. */
  onRecovered: (() => void) | undefined
  /** The first process of a session ends. The lock is held. */
  onLeaderEnd: ((slot: number) => void) | undefined
  /** Test hook, called after each noted store and at the lock's edges. */
  chaos: (() => void) | undefined
  /** Longest sleep without a break, or 0 for sleeping until woken. */
  napMs = 0
  /** Runs before a sleep while another Worker cannot get a Wasm memory. */
  onStarving: (() => void) | undefined
  protected afterNap: ArrayBuffer | undefined
  /** Blocks a new pipe gets, a power of two. */
  readonly mutex: SharedLock
  private readonly log: number
  private readonly count: number
  private readonly never = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  /** Words that change by one after the unlock, and wake who sleeps on them. */
  readonly wakes: number[] = []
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
    for (const add of modules.kernel) add(this)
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
  /** Runs an update if the lock is free this moment. Never waits, so the page may use it. */
  tryUpdate(change: () => void): boolean {
    if (!this.mutex.tryTake()) return false
    this.finish(change)
    return true
  }

  /** Changes a word that others may already rely on. */
  set(at: number, value: number): void {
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
  savepoint(): void {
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
    // The page has no row among the Workers. It waits for the word itself.
    if (worker >= MAX_WORKERS) return void Atomics.notify(words, at)
    if (worker === this.worker) return this.onWake?.(slot)
    if (worker === NONE) return
    Atomics.or(words, WORKER_BASE + worker * W.WORDS + W.Woken + (slot >>> 5), 1 << (slot % LOW_BITS))
    this.wakeWorker(worker)
  }
  /** Calls `on` for each process here that another Worker has woken since the last time, however many wait. */
  takeWoken(on: (slot: number) => void): void {
    const row = WORKER_BASE + this.worker * W.WORDS + W.Woken
    for (let part = 0; part < MASK_WORDS; part++) {
      if (Atomics.load(this.words, row + part) === 0) continue
      let mask = Atomics.exchange(this.words, row + part, 0)
      while (mask !== 0) {
        const bit = 31 - Math.clz32(mask)
        mask &= ~(1 << bit)
        on(part * LOW_BITS + bit)
      }
    }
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
  undoAll(): void {
    settle(this.words, this.at)
  }

  /** Runs one update. A throw inside, such as a guest's exhausted stack, changes nothing. */
  update<T>(change: () => T): T {
    this.lock()
    return this.finish(change)
  }
  private finish<T>(change: () => T): T {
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
    this.finishClosed()
    this.onRecovered?.()
    const row = WORKER_BASE + worker * W.WORDS
    this.set(row + W.State, WorkerState.Dead)
    this.endWorkerProcesses(worker, 0)
    this.retag(QUARANTINE_TAG + worker, 0)
    this.set(row + W.Memories, 0)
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
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      const row = WORKER_BASE + worker * W.WORDS + W.Woken
      for (let part = 0; part < MASK_WORDS; part++) Atomics.store(words, row + part, -1)
      this.wakeWorker(worker)
    }
  }

  // Blocks of shared data: pipe buffers, arguments and fork memory

  allocate(count: number, tag: number): number {
    const first = this.freeRun(count)
    const found = first === NONE && this.takeBack() ? this.freeRun(count) : first
    if (found === NONE) return NONE
    for (let i = 0; i < count; i++) this.set(BLOCK_BASE + found + i, tag)
    this.set(G.Blocks, this.words[G.Blocks]! + count)
    return found
  }
  private freeRun(count: number): number {
    let run = 0
    for (let block = 0; block < MAX_BLOCKS; block++) {
      run = this.words[BLOCK_BASE + block] === 0 ? run + 1 : 0
      if (run === count) return block - count + 1
    }
    return NONE
  }

  free(first: number, count: number): void {
    for (let i = 0; i < count; i++) this.set(BLOCK_BASE + first + i, 0)
    this.set(G.Blocks, this.words[G.Blocks]! - count)
  }
  /** Whether somebody who can do without may have a block. */
  hasSpareBlock(): boolean {
    return this.words[G.Blocks]! < MAX_BLOCKS - KEPT_BLOCKS || this.takeBack()
  }
  /** Frees the blocks of pipes with nothing in them. Nothing is lost when this is undone. */
  private takeBack(): boolean {
    const { words } = this
    let found = false
    for (let pipe = 0; pipe < MAX_PIPES; pipe++) {
      const row = PIPE_BASE + pipe * I.WORDS
      if (words[row + I.State] === 0 || words[row + I.Block] === NONE || this.held(pipe) > 0) continue
      this.free(words[row + I.Block]!, 1)
      this.set(row + I.Block, NONE)
      this.set(row + I.Bytes, SMALL_PIPE_BYTES)
      found = true
    }
    return found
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
    words.fill(0, row + 1, row + P.Fds + words[row + P.FdHigh]!)
    words[row + P.Wake] = wake
    words[row + P.Pid] = pid
    words[row + P.Parent] = parent
    words[row + P.Group] = group || pid
    words[row + P.Session] = pid
    words[row + P.Worker] = NONE
    words[row + P.Umask] = 0o22
    this.set(row + P.State, state)
    return pid
  }

  /** The agent that starts the first program and reads its output. */
  createHost(worker: number): number {
    return this.update(() => {
      const slot = this.freeSlot()
      if (slot === NONE) return NONE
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
      words[row + P.NoChildStop] = words[from + P.NoChildStop]!
      words[row + P.Session] = words[from + P.Session]!
      words[row + P.Terminal] = words[from + P.Terminal]!
      words[row + P.FileLimit] = words[from + P.FileLimit]!
      words[row + P.FileLimitHard] = words[from + P.FileLimitHard]!
      words[row + P.Uid] = words[from + P.Uid]!
      words[row + P.Gid] = words[from + P.Gid]!
      words[row + P.Gateway] = words[from + P.Gateway]!
      words[row + P.Cwd] = words[from + P.Cwd]!
      if (words[row + P.Cwd]) this.addRef(words[row + P.Cwd]! - 1)
      const high = words[from + P.FdHigh]!
      words[row + P.FdHigh] = high
      for (let fd = 0; fd < high; fd++) {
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

  /** Gives `slot` to the most recently used idle Worker that has the module. */
  private dispatch(slot: number): boolean {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const module = words[row + P.JobModule]!
    const best = this.idleWorker(module)
    if (best === NONE) return false
    this.set(WORKER_BASE + best * W.WORDS + W.State, WorkerState.Busy)
    this.set(row + P.Worker, best)
    this.set(row + P.State, ProcState.Running)
    this.wakes.push(row + P.Wake)
    return true
  }

  private idleWorker(module: number): number {
    const { words } = this
    const mask = module < LOW_BITS ? W.ModulesLow : W.ModulesHigh
    let best = NONE
    let bestUse = -1
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      const at = WORKER_BASE + worker * W.WORDS
      if (worker === this.worker || words[at + W.State] !== WorkerState.Idle) continue
      if (!(words[at + mask]! & (1 << (module % LOW_BITS)))) continue
      if (words[at + W.Used]! <= bestUse) continue
      best = worker
      bestUse = words[at + W.Used]!
    }
    return best
  }

  /** Whether another Worker is idle and has the module. Without the lock, so only a hint. */
  hasIdleWorker(module: number): boolean {
    return this.idleWorker(module) !== NONE
  }

  /** The page keeps an eye on this word, and starts Workers up to its limit. */
  demandWorker(): void {
    Atomics.add(this.words, G.Demand, 1)
    Atomics.notify(this.words, G.Demand)
  }

  /**
   * Moves a process of this Worker to an idle one. With none idle it stays, unless `queue` says that it
   * cannot: then the next Worker that has nothing to do takes it.
   */
  dispatchJob(slot: number, job: JobRequest, queue: boolean): boolean {
    const moved = this.update(() => {
      if (!queue && this.idleWorker(job.module) === NONE) return false
      this.setJob(slot, job)
      if (this.dispatch(slot)) return true
      const row = PROC_BASE + slot * P.WORDS
      this.set(row + P.State, ProcState.Ready)
      this.set(row + P.Worker, NONE)
      return true
    })
    if (this.proc(slot, P.State) === ProcState.Ready || !moved) this.demandWorker()
    return moved
  }

  /**
   * A process that was given to this Worker and has not started here, or else a queued one. It makes the Worker busy
   * in the same step. Otherwise it could be given another one that it finds only after the first has ended.
   */
  nextJob(): number {
    // Without the lock first, because this is asked often and seldom true.
    if (this.givenJob() === NONE && this.queuedJob() === NONE) return NONE
    return this.update(() => {
      const given = this.givenJob()
      if (given !== NONE) return given
      const queued = this.queuedJob()
      if (queued === NONE) return NONE
      const row = PROC_BASE + queued * P.WORDS
      this.set(row + P.State, ProcState.Running)
      this.set(row + P.Worker, this.worker)
      const state = WORKER_BASE + this.worker * W.WORDS + W.State
      if (this.words[state] === WorkerState.Idle) this.set(state, WorkerState.Busy)
      return queued
    })
  }
  private givenJob(): number {
    return this.findJob((row) => this.words[row + P.State] === ProcState.Running && this.words[row + P.Worker] === this.worker)
  }
  private queuedJob(): number {
    return this.findJob((row) => this.words[row + P.State] === ProcState.Ready && this.knows(this.words[row + P.JobModule]!))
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
  setLoad(processes: number): void {
    this.words[WORKER_BASE + this.worker * W.WORDS + W.Load] = processes
  }

  private knows(module: number): boolean {
    const mask = module < LOW_BITS ? W.ModulesLow : W.ModulesHigh
    return (this.words[WORKER_BASE + this.worker * W.WORDS + mask]! & (1 << (module % LOW_BITS))) !== 0
  }

  addModule(module: number): void {
    const at = WORKER_BASE + this.worker * W.WORDS + (module < LOW_BITS ? W.ModulesLow : W.ModulesHigh)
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
      const high = this.words[row + P.FdHigh]!
      for (let fd = 0; fd < high; fd++)
        if (this.words[row + P.Fds + fd]! & FD_CLOEXEC) {
          this.closeLocked(slot, fd)
          this.savepoint()
        }
      this.set(row + P.Caught, 0)
      this.set(row + P.Critical, 0)
      this.set(row + P.Suspended, 0)
      this.set(row + P.Executed, 1)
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
    const high = words[row + P.FdHigh]!
    for (let fd = 0; fd < high; fd++) {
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
    leaveGroups(this, slot)
    release(this, row)
    if (words[row + P.Session] === words[row + P.Pid]) this.onLeaderEnd?.(slot)
    this.savepoint()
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
    let count = 0
    for (let block = 0; block < MAX_BLOCKS; block++) {
      if (words[BLOCK_BASE + block] !== from) continue
      this.set(BLOCK_BASE + block, to)
      count++
    }
    if (to === 0 && count > 0) this.set(G.Blocks, words[G.Blocks]! - count)
  }

  /** Collects a child: writes [pid, status] into `out`, or zeros when there is none yet. */
  wait(slot: number, which: WaitFor, id: number, hang: boolean, out: Int32Array, keep = false, events: number = WaitEvent.Ended): number {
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
        if (state !== ProcState.Zombie) {
          if (this.tellNews(row, events, out, keep)) return 0
          continue
        }
        if (!(events & WaitEvent.Ended)) continue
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

  /** Whether a child has stopped or gone on since its parent was last told. */
  private tellNews(row: number, events: number, out: Int32Array, keep: boolean): boolean {
    const { words } = this
    const news: ChildNews = words[row + P.News]!
    if (news === ChildNews.NONE || !(events & (news === ChildNews.STOPPED ? WaitEvent.Stopped : WaitEvent.Continued))) return false
    out[0] = words[row + P.Pid]!
    out[1] = news === ChildNews.STOPPED ? stoppedBy(words[row + P.NewsSignal]!) : CONTINUED
    if (!keep) this.set(row + P.News, ChildNews.NONE)
    return true
  }

  // Signals

  /** A fatal signal only marks the process. Its own Worker ends it at the next check. */
  sendLocked(slot: number, signal: number): void {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    if (words[row + P.State] === ProcState.Zombie) return
    const bit = bitOf(signal)
    if (bit & STOPS) this.forget(row, bitOf(Signal.CONT))
    if (signal === Signal.CONT) {
      this.forget(row, STOPS)
      resume(this, slot)
    }
    const caught = (words[row + P.Caught]! & bit) !== 0
    const blocked = (words[row + P.Blocked]! & bit) !== 0 && signal !== Signal.KILL
    const dropped = ((words[row + P.Ignored]! | (caught ? 0 : DISCARDED)) & bit) !== 0
    if (dropped && !blocked) return
    this.wakes.push(row + P.Wake)
    if (signal === Signal.KILL) this.endBy(row, signal)
    else if (caught || blocked || words[row + P.Critical] !== 0) {
      this.set(row + P.Pending, words[row + P.Pending]! | bit)
      // A process changes its own mask without the lock, and then looks at what waits. One of us sees the other.
      Atomics.or(words, row + P.Pending, 0)
      this.settle(row)
    } else if (bit & STOPS) stop(this, slot, signal)
    else this.endBy(row, signal)
  }
  /** The first signal that ends a process counts, and of those that find it stopped the one it would take first. */
  private endBy(row: number, signal: number): void {
    const first = this.words[row + P.Kill]!
    const comesFirst = first === 0 || signal === Signal.KILL || (this.words[row + P.Stopped] !== 0 && takenFirst(bitOf(first) | bitOf(signal)) === signal)
    if (comesFirst) this.set(row + P.Kill, signal)
  }
  private forget(row: number, signals: number): void {
    const pending = this.words[row + P.Pending]!
    if (pending & signals) this.set(row + P.Pending, pending & ~signals)
  }

  /** After a change of mask or disposition, a pending signal may now be fatal. */
  private settle(row: number): void {
    const { words } = this
    const free = words[row + P.Pending]! & ~Atomics.load(words, row + P.Blocked) & ~words[row + P.Caught]!
    if (free === 0 || words[row + P.Critical]! > 0) return
    this.set(row + P.Pending, words[row + P.Pending]! & ~free)
    const wanted = free & ~words[row + P.Ignored]! & ~DISCARDED
    if (wanted & ~STOPS) this.endBy(row, takenFirst(wanted & ~STOPS))
    else if (wanted) stop(this, (row - PROC_BASE) / P.WORDS, lowest(wanted))
  }

  /** `sender` is a process number, or 0. */
  kill(pid: number, signal: number, sender = 0): number {
    return this.update(() => {
      const { words } = this
      for (let slot = 0; slot < MAX_PROCS; slot++) {
        const row = PROC_BASE + slot * P.WORDS
        if (words[row + P.State] === ProcState.Free || words[row + P.Pid] !== pid) continue
        if (signal === Signal.CHLD) {
          this.set(row + P.ChildPid, sender)
          this.set(row + P.ChildStatus, SENT)
        }
        if (signal > 0) this.sendLocked(slot, signal)
        return 0
      }
      return -Errno.SRCH
    })
  }

  killGroup(group: number, signal: number): number {
    return this.update(() => (signalGroup(this, group, signal) ? 0 : -Errno.SRCH))
  }
  setsid(slot: number): number {
    return this.update(() => setsid(this, slot))
  }
  setpgid(caller: number, slot: number, group: number): number {
    return this.update(() => setpgid(this, caller, slot, group))
  }
  /** It is stopped, and only going on or SIGKILL changes that. */
  isStopped(slot: number): boolean {
    return this.proc(slot, P.Stopped) !== 0 && this.proc(slot, P.Kill) !== Signal.KILL
  }
  /** A signal has ended it. One that is stopped ends when it goes on. */
  isEnding(slot: number): boolean {
    return this.proc(slot, P.Kill) !== 0 && !this.isStopped(slot)
  }

  dispose(slot: number, signal: number, how: Disposition, noChildWait: boolean, noChildStop = false): number {
    const bit = bitOf(signal)
    if (signal < 1 || signal > MAX_SIGNAL || bit & UNCATCHABLE) return -Errno.INVAL
    const row = PROC_BASE + slot * P.WORDS
    this.update(() => {
      const { words } = this
      this.set(row + P.Caught, how === Disposition.Handle ? words[row + P.Caught]! | bit : words[row + P.Caught]! & ~bit)
      this.set(row + P.Ignored, how === Disposition.Ignore ? words[row + P.Ignored]! | bit : words[row + P.Ignored]! & ~bit)
      if (signal === Signal.CHLD) {
        this.set(row + P.NoChildWait, noChildWait ? 1 : 0)
        this.set(row + P.NoChildStop, noChildStop ? 1 : 0)
      }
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

  /** For a handler that runs meanwhile and may call `suspend` too. */
  setSuspended(slot: number, isSuspended: number, saved: number): void {
    const row = PROC_BASE + slot * P.WORDS
    this.update(() => {
      this.set(row + P.Suspended, isSuspended)
      this.set(row + P.SavedMask, saved)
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
    return pending !== 0 && (pending & words[row + P.Caught]! & ~words[row + P.Blocked]!) !== 0 && words[row + P.Critical] === 0 && words[row + P.Stopped] === 0
  }
  /** Signals are deferred, and one waits that would run a handler, or stop or end the process. */
  isPutOff(slot: number): boolean {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    return words[row + P.Critical] !== 0 && (Atomics.load(words, row + P.Pending) & ~words[row + P.Blocked]!) !== 0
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

  /** For a stopped process. Zero when it went on in this moment. */
  blockWhileStopped(slot: number): number {
    const blocked = this.block(slot)
    return this.isStopped(slot) ? blocked : 0
  }

  /** For a wait that only time or a signal ends. */
  blockUntil(slot: number): number {
    return this.block(slot)
  }

  block(slot: number): number {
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

  addRef(file: number): void {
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
  newFile(kind: FileKind, object: number, flags: number): number {
    const file = this.freeFile()
    if (file !== NONE) this.fillFile(file, kind, object, 0, flags)
    return file
  }

  private fdLimit(slot: number): number {
    return Math.min(MAX_FDS, this.words[PROC_BASE + slot * P.WORDS + P.FileLimit]! || MAX_FDS)
  }

  private freeFd(slot: number, from: number): number {
    const base = PROC_BASE + slot * P.WORDS + P.Fds
    const limit = this.fdLimit(slot)
    for (let fd = from; fd < limit; fd++) if (!this.words[base + fd]) return fd
    return NONE
  }
  bind(slot: number, from: number, file: number, flags: number): number {
    const fd = this.freeFd(slot, from)
    if (fd === NONE) return -Errno.MFILE
    this.setFd(slot, fd, (file + 1) | flags)
    this.addRef(file)
    return fd
  }
  private setFd(slot: number, fd: number, word: number): void {
    const row = PROC_BASE + slot * P.WORDS
    if (fd >= this.words[row + P.FdHigh]!) this.set(row + P.FdHigh, fd + 1)
    this.set(row + P.Fds + fd, word)
  }

  /** All descriptors of a process are below this one. */
  fdHigh(slot: number): number {
    return this.words[PROC_BASE + slot * P.WORDS + P.FdHigh]!
  }
  /** The description behind a descriptor, or -1. */
  file(slot: number, fd: number): number {
    if (fd < 0 || fd >= MAX_FDS) return NONE
    return (this.words[PROC_BASE + slot * P.WORDS + P.Fds + fd]! & FD_FILE) - 1
  }

  fdWord(slot: number, fd: number): number {
    if (fd < 0 || fd >= MAX_FDS) return 0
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
    this.setFd(slot, nextFd, (nextFile + 1) | fdFlags)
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
      if (this.fdWord(slot, target) !== 0) this.closeLocked(slot, target)
      this.setFd(slot, target, (file + 1) | flags)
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
    if (this.words[G.Locks] !== 0) this.locks!.descriptorClosed(slot, file, this.inodeOf(file))
    this.dropFile(file)
  }
  /** The handle in the file store, or 0 for what is not there. */
  handleOf(file: number): number {
    const kind: FileKind = this.fileWord(file, F.Kind)
    if (isStored(kind)) return this.fileWord(file, F.Object)
    return this.types[kind]?.handleOf?.(file) ?? 0
  }
  private inodeOf(file: number): number {
    const handle = this.handleOf(file)
    return handle === 0 ? 0 : this.handles!.inodeOf(handle)
  }

  dropFile(file: number): void {
    const at = FILE_BASE + file * F.WORDS + F.Refs
    const refs = this.words[at]! - 1
    this.set(at, refs)
    if (refs === 0) this.closeFile(file)
  }
  /** What has long work here may take it in steps, with a `savepoint` after each: `finishClosed` does the rest. */
  private closeFile(file: number): void {
    const { words } = this
    const row = FILE_BASE + file * F.WORDS
    const kind: FileKind = words[row + F.Kind]!
    if (words[row + F.Watches] !== 0) this.onWatchedClosed!(file)
    if (words[G.Locks] !== 0) this.locks!.closed(file, this.inodeOf(file))
    const handle = this.handleOf(file)
    if (kind >= FIRST_ADDED_KIND) this.types[kind]!.closed(file)
    this.set(row + F.Kind, FileKind.Free)
    words[G.FileHint] = file
    if (handle !== 0) this.handles!.release(handle)
    if (kind === FileKind.PipeRead || kind === FileKind.PipeWrite) this.closeEnd(words[row + F.Object]!, kind)
  }

  /** Whoever ended in the middle of closing a file left its row without a descriptor. */
  private finishClosed(): void {
    for (let file = 0; file < MAX_FILES; file++) {
      const row = FILE_BASE + file * F.WORDS
      if (this.words[row + F.Kind] === FileKind.Free || this.words[row + F.Refs] !== 0) continue
      this.closeFile(file)
      this.savepoint()
    }
  }

  // Pipes

  pipe(slot: number, cloexec: boolean): readonly [number, number] | number {
    return this.update(() => {
      const pipe = this.newPipe()
      if (pipe === NONE) return -Errno.MFILE
      const flags = cloexec ? FD_CLOEXEC : 0
      const ends = [this.newFile(FileKind.PipeRead, pipe, Access.Read << FILE_ACCESS), this.newFile(FileKind.PipeWrite, pipe, Access.Write << FILE_ACCESS)]
      const read = ends.includes(NONE) ? -Errno.NFILE : this.bind(slot, 0, ends[0]!, flags)
      const write = read < 0 ? read : this.bind(slot, 0, ends[1]!, flags)
      if (write >= 0) return [read, write] as const
      // Take everything back.
      this.undoAll()
      return write
    })
  }
  /** A ring with a reader and a writer, which whoever asked for it closes one by one with `closeEnd`. */
  newPipe(): number {
    const { words } = this
    const hint = words[G.PipeHint]!
    for (let i = 0; i < MAX_PIPES; i++) {
      const pipe = (hint + i) % MAX_PIPES
      const row = PIPE_BASE + pipe * I.WORDS
      if (words[row + I.State]) continue
      words.fill(0, row + 1, row + I.WORDS)
      words[row + I.Block] = NONE
      words[row + I.Bytes] = SMALL_PIPE_BYTES
      words[row + I.Readers] = 1
      words[row + I.Writers] = 1
      this.set(row + I.State, 1)
      words[G.PipeHint] = (pipe + 1) % MAX_PIPES
      return pipe
    }
    return NONE
  }
  /** Where the bytes of a pipe begin. */
  ringOf(pipe: number): number {
    const block = this.words[PIPE_BASE + pipe * I.WORDS + I.Block]!
    return block === NONE ? RING_BASE + pipe * SMALL_PIPE_BYTES : DATA_BASE + block * BLOCK_BYTES
  }
  /** Gives a pipe a block in place of its small ring, if it has none and there is one. */
  grow(pipe: number): boolean {
    const { words, bytes } = this
    const row = PIPE_BASE + pipe * I.WORDS
    if (words[row + I.Block] !== NONE || !this.hasSpareBlock()) return false
    const block = this.allocate(1, PIPE_TAG + pipe)
    if (block === NONE) return false
    const [from, to] = [RING_BASE + pipe * SMALL_PIPE_BYTES, DATA_BASE + block * BLOCK_BYTES]
    // Its bytes keep their places in the stream, which may go around the end of the small ring.
    const head = words[row + I.Head]!
    for (let at = words[row + I.Tail]!; at !== head; ) {
      const inSmall = at & (SMALL_PIPE_BYTES - 1)
      const count = Math.min((head - at) | 0, SMALL_PIPE_BYTES - inSmall)
      bytes.copyWithin(to + (at & (BLOCK_BYTES - 1)), from + inSmall, from + inSmall + count)
      at = (at + count) | 0
    }
    this.set(row + I.Block, block)
    this.set(row + I.Bytes, BLOCK_BYTES)
    // Whoever waited for room has it now.
    if (words[row + I.Need] !== 0) this.wakeWaiters(row + I.WriteWait)
    this.set(row + I.Need, 0)
    return true
  }
  /** Whether a pipe takes a small write as a whole. */
  hasRoom(pipe: number): boolean {
    const row = PIPE_BASE + pipe * I.WORDS
    if (this.words[row + I.Bytes]! - this.held(pipe) >= PIPE_BUF) return true
    return this.words[row + I.Block] === NONE && this.hasSpareBlock()
  }

  closeEnd(pipe: number, kind: FileKind): void {
    const { words } = this
    const row = PIPE_BASE + pipe * I.WORDS
    const at = row + (kind === FileKind.PipeRead ? I.Readers : I.Writers)
    this.set(at, words[at]! - 1)
    if (words[at]! > 0) return
    this.wakeWaiters(row + (kind === FileKind.PipeRead ? I.WriteWait : I.ReadWait))
    if (words[row + I.Readers]! + words[row + I.Writers]! > 0) return
    if (words[row + I.Block] !== NONE) this.free(words[row + I.Block]!, 1)
    this.set(row + I.State, 0)
    words[G.PipeHint] = pipe
  }

  wakeWaiters(at: number): void {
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
    if (this.words[at + MASK_WORDS] !== 0) this.onWatched!(at)
  }

  waitOn(slot: number, at: number): number {
    const word = at + (slot >>> 5)
    this.set(word, this.words[word]! | (1 << (slot % LOW_BITS)))
    return this.block(slot)
  }

  /** Sets `revents` of each entry and counts the ready ones, or answers WOULD_BLOCK if there are none. */
  poll(slot: number, entries: readonly PollRequest[], now: boolean): number {
    return this.update(() => {
      let ready = 0
      this.soonest = Infinity
      for (const entry of entries) {
        entry.revents = this.readiness(this.file(slot, entry.fd), entry.want, slot)
        if (entry.revents !== 0) ready++
      }
      if (ready > 0 || now) return ready
      const wait = (list: number): void => void this.waitOn(slot, list)
      for (const { fd, want } of entries) this.watch(this.file(slot, fd), want, wait)
      return this.block(slot)
    })
  }

  readiness(file: number, want: number, slot: number): number {
    if (file < 0) return Ready.Invalid
    const read = want & Access.Read ? Ready.In : 0
    const write = want & Access.Write ? Ready.Out : 0
    const kind: FileKind = this.fileWord(file, F.Kind)
    if (kind >= FIRST_ADDED_KIND) return this.types[kind]!.readiness(file, want, slot)
    if (kind === FileKind.Terminal) return write | (this.held(this.terminalWord(this.fileWord(file, F.Object), T.Input)) > 0 ? read : 0)
    if (kind !== FileKind.PipeRead && kind !== FileKind.PipeWrite) return read | write
    const { words } = this
    const pipe = this.fileWord(file, F.Object)
    const row = PIPE_BASE + pipe * I.WORDS
    if (kind === FileKind.PipeRead) return (this.held(pipe) > 0 ? read : 0) | (words[row + I.Writers] === 0 ? Ready.Hup : 0)
    return (this.hasRoom(pipe) ? write : 0) | (words[row + I.Readers] === 0 ? Ready.Err : 0)
  }

  /** Bytes in a pipe. */
  held(pipe: number): number {
    const row = PIPE_BASE + pipe * I.WORDS
    return (this.words[row + I.Head]! - this.words[row + I.Tail]!) | 0
  }

  /** Calls `on` with every list that is woken when the file's readiness may have changed. */
  watch(file: number, want: number, on: (list: number) => void): void {
    if (file < 0) return
    const kind: FileKind = this.fileWord(file, F.Kind)
    if (kind >= FIRST_ADDED_KIND) return this.types[kind]!.watch(file, want, on)
    const object = this.fileWord(file, F.Object)
    if (kind === FileKind.Terminal) on(PIPE_BASE + this.terminalWord(object, T.Input) * I.WORDS + I.ReadWait)
    if (kind === FileKind.PipeRead) on(PIPE_BASE + object * I.WORDS + I.ReadWait)
    if (kind === FileKind.PipeWrite) this.watchRoom(object, on)
  }
  /**
   * Waits until a pipe has room for `bytes`. Linux and FreeBSD wake writers a page at a time, so that a reader of
   * single bytes does not wake a large writer for each. Their small writers wait longer than they must.
   */
  private waitForRoom(slot: number, row: number, bytes: number): number {
    this.needRoom(row, bytes)
    return this.waitOn(slot, row + I.WriteWait)
  }
  /** Calls `on` with the list of those who wait to write to a pipe, and sees to it that it is woken. */
  watchRoom(pipe: number, on: (list: number) => void): void {
    this.needRoom(PIPE_BASE + pipe * I.WORDS, PIPE_BUF)
    on(PIPE_BASE + pipe * I.WORDS + I.WriteWait)
  }
  private needRoom(row: number, bytes: number): void {
    const need = this.words[row + I.Need]!
    if (need === 0 || bytes < need) this.set(row + I.Need, bytes)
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
    return this.update(() => this.fromPipe(slot, pipe, nonblocking, target))
  }
  /** The same as part of an update. */
  fromPipe(slot: number, pipe: number, nonblocking: boolean, target: Uint8Array): number {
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
    const base = this.ringOf(pipe)
    const from = tail & (size - 1)
    const first = Math.min(count, size - from)
    target.set(bytes.subarray(base + from, base + from + first))
    if (first < count) target.set(bytes.subarray(base, base + count - first), first)
    this.set(row + I.Tail, (tail + count) | 0)
    const need = words[row + I.Need]!
    // Only when it was too little before. Whoever watches for changes hears of each one once.
    if (need !== 0 && size - held < need && size - held + count >= need) {
      this.set(row + I.Need, 0)
      this.wakeWaiters(row + I.WriteWait)
    }
    return count
  }

  /** Writes what fits. A write of up to PIPE_BUF bytes goes in whole or not at all. */
  writePipe(slot: number, pipe: number, nonblocking: boolean, source: Uint8Array): number {
    return this.update(() => this.intoPipe(slot, pipe, nonblocking, source))
  }
  /** The same as part of an update. */
  intoPipe(slot: number, pipe: number, nonblocking: boolean, source: Uint8Array): number {
    const { words, bytes } = this
    const { length } = source
    const row = PIPE_BASE + pipe * I.WORDS
    if (length === 0) return 0
    if (words[row + I.Readers] === 0) return -Errno.PIPE
    const head = words[row + I.Head]!
    const held = (head - words[row + I.Tail]!) | 0
    if (length > words[row + I.Bytes]! - held) this.grow(pipe)
    const size = words[row + I.Bytes]!
    const room = size - held
    if (room === 0 || (length <= PIPE_BUF && room < length))
      return nonblocking ? -Errno.AGAIN : this.waitForRoom(slot, row, Math.min(length, PIPE_BUF))
    const count = Math.min(room, length)
    const base = this.ringOf(pipe)
    const to = head & (size - 1)
    const first = Math.min(count, size - to)
    bytes.set(first < length ? source.subarray(0, first) : source, base + to)
    if (first < count) bytes.set(source.subarray(first, count), base)
    this.set(row + I.Head, (head + count) | 0)
    this.wakeWaiters(row + I.ReadWait)
    return count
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
      for (let fd = 0; fd < MAX_FDS; fd++) {
        if (this.file(slot, fd) >= 0) refs[this.file(slot, fd)]!++
        if (fd >= words[PROC_BASE + slot * P.WORDS + P.FdHigh]! && this.fdWord(slot, fd) !== 0) wrong.push(`process ${slot} has descriptor ${fd} above all`)
      }
      if (words[PROC_BASE + slot * P.WORDS + P.Cwd]) refs[words[PROC_BASE + slot * P.WORDS + P.Cwd]! - 1]!++
    }
    const readers = new Int32Array(MAX_PIPES)
    const writers = new Int32Array(MAX_PIPES)
    for (let file = 0; file < MAX_FILES; file++) {
      const kind = this.fileWord(file, F.Kind)
      const expected = kind === FileKind.Free ? 0 : this.fileWord(file, F.Refs)
      if (kind !== FileKind.Free && expected === 0) wrong.push(`file ${file}: open, and nobody has it`)
      if (refs[file] !== expected) wrong.push(`file ${file}: ${expected} refs noted, ${refs[file]} held`)
      if (kind === FileKind.PipeRead) readers[this.fileWord(file, F.Object)]!++
      if (kind === FileKind.PipeWrite) writers[this.fileWord(file, F.Object)]!++
    }
    this.onAudit?.(readers, writers)
    const owned = new Int32Array(MAX_BLOCKS)
    for (let pipe = 0; pipe < MAX_PIPES; pipe++) {
      const row = PIPE_BASE + pipe * I.WORDS
      if (!words[row + I.State]) {
        if (readers[pipe]! + writers[pipe]! > 0) wrong.push(`pipe ${pipe} is free but has open ends`)
        continue
      }
      const block = words[row + I.Block]!
      if (block !== NONE) owned[block] = PIPE_TAG + pipe
      if (words[row + I.Bytes] !== (block === NONE ? SMALL_PIPE_BYTES : BLOCK_BYTES)) wrong.push(`pipe ${pipe} has ${words[row + I.Bytes]} bytes`)
      if (words[row + I.Readers] !== readers[pipe] || words[row + I.Writers] !== writers[pipe])
        wrong.push(`pipe ${pipe}: ${words[row + I.Readers]}/${words[row + I.Writers]} noted, ${readers[pipe]}/${writers[pipe]} held`)
    }
    if (this.counts().blocks !== words[G.Blocks]) wrong.push(`${words[G.Blocks]} blocks noted, ${this.counts().blocks} taken`)
    for (let block = 0; block < MAX_BLOCKS; block++) {
      const tag = words[BLOCK_BASE + block]!
      if (tag >= MODULE_TAG) continue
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
