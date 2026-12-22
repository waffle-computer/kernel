// The kernel's tables and the operations on them. Every Worker runs this code on the same shared
// words. One lock guards all of it. Every change to a live word is first noted in the caller's
// journal, so a Worker that dies or throws halfway leaves enough behind to undo its update.
import { AsyncWait } from "./async-wait.ts"
import {
  Access,
  BLOCK_BASE,
  BLOCK_BYTES,
  DATA_BASE,
  Errno,
  exited,
  F,
  FD_CLOEXEC,
  FD_FILE,
  FD_PREOPEN,
  FILE_ACCESS,
  FILE_BASE,
  FILE_FLAGS,
  FileKind,
  G,
  I,
  Job,
  JOURNAL_BASE,
  JOURNAL_WORDS,
  LOCK_OWNER,
  LOCK_WAITERS,
  MAX_BLOCKS,
  MAX_FDS,
  MAX_FILES,
  MAX_PIPES,
  MAX_PROCS,
  MAX_SIGNAL,
  MAX_WORKERS,
  NONE,
  P,
  PIPE_BASE,
  PIPE_BUF,
  PIPE_BYTES,
  PROC_BASE,
  ProcState,
  Signal,
  signaled,
  W,
  WORKER_BASE,
  WorkerState,
  WOULD_BLOCK,
} from "./layout.ts"

const LOCK_SPINS = 200
const LOW_BITS = 32
const FIRST_PID = 2
const ALL_FDS = MAX_FDS
const NAP_BYTES = 1024
/** Block tags: 0 is free, then one per process, one per pipe, one per Worker that may still write. */
const PIPE_TAG = MAX_PROCS + 1
const QUARANTINE_TAG = PIPE_TAG + MAX_PIPES
const NONBLOCK = 4
const lowest = (mask: number) => 31 - Math.clz32(mask & -mask)

const bitOf = (signal: number) => 1 << signal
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
  readonly words: Int32Array
  readonly bytes: Uint8Array
  /** The caller's wake word as it was when an operation answered WOULD_BLOCK. */
  parkedAt = 0
  /** Set when idle Workers wait for a message instead of the shared word. */
  wakeWorker: ((worker: number) => void) | undefined
  /** Test hook, called after each journaled store and at the lock's edges. */
  chaos: (() => void) | undefined
  /** False leaves the journal out, to measure what it costs. Nothing can be undone then. */
  journaled = true
  /** Longest sleep without a break, or 0 for sleeping until woken. */
  napMs = 0
  /** Runs before a sleep while another Worker cannot get a Wasm memory. */
  onStarving: (() => void) | undefined
  protected afterNap: ArrayBuffer | undefined
  /** Blocks a new pipe gets, a power of two. */
  pipeBlocks = PIPE_BYTES / BLOCK_BYTES
  private readonly owner: number
  private readonly journal: number
  private noted = 0
  private asyncWait: AsyncWait | undefined
  private readonly never = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  private readonly wakes: number[] = []

  constructor(
    readonly shared: SharedArrayBuffer,
    readonly worker: number,
  ) {
    this.words = new Int32Array(shared, 0, DATA_BASE / Int32Array.BYTES_PER_ELEMENT)
    this.bytes = new Uint8Array(shared)
    this.owner = worker + 1
    this.journal = JOURNAL_BASE + worker * JOURNAL_WORDS
  }

  // The lock

  private tryLock(): boolean {
    return Atomics.compareExchange(this.words, G.Lock, 0, this.owner) === 0
  }

  lock(): void {
    this.take()
    if (this.condemned) {
      this.releaseFor(this.worker)
      throw new Condemned("this Worker was told to stop")
    }
    this.chaos?.()
  }

  private get condemned(): boolean {
    return this.worker < MAX_WORKERS && this.words[WORKER_BASE + this.worker * W.WORDS + W.Condemned] !== 0
  }

  /**
   * Frees the lock if a condemned Worker holds it. Such a Worker took it after it was marked, so it
   * changed nothing and never will. It may die in that moment, so its killer calls this too, until
   * the Worker is gone. Compare-and-swap, because either of them may be late.
   */
  releaseFor(worker: number): boolean {
    const { words } = this
    const seen = Atomics.load(words, G.Lock)
    if ((seen & LOCK_OWNER) !== worker + 1) return false
    if (Atomics.compareExchange(words, G.Lock, seen, 0) !== seen) return false
    Atomics.notify(words, G.Lock)
    return true
  }

  private take(): void {
    const { words } = this
    if ((Atomics.load(words, G.Lock) & LOCK_OWNER) === this.owner) return this.resume()
    for (let i = 0; i < LOCK_SPINS; i++) if (this.tryLock()) return
    for (;;) {
      const seen = Atomics.load(words, G.Lock)
      if (seen === 0) {
        if (Atomics.compareExchange(words, G.Lock, 0, this.owner | LOCK_WAITERS) === 0) return
        continue
      }
      const marked = seen | LOCK_WAITERS
      if (marked !== seen && Atomics.compareExchange(words, G.Lock, seen, marked) !== seen) continue
      Atomics.wait(words, G.Lock, marked)
      if (this.condemned) throw new Condemned("this Worker was told to stop")
    }
  }

  /** An update of ours threw and even its undo ran out of stack. We still hold the lock. */
  private resume(): void {
    this.words[G.WordsUndone]! += this.undo(this.worker)
    this.noted = 0
    this.wakes.length = 0
  }

  /** For the page, which may not sleep. */
  async lockAsync(): Promise<void> {
    while (!this.tryLock()) await new Promise((resolve) => setTimeout(resolve))
  }

  private unlock(): void {
    const seen = Atomics.exchange(this.words, G.Lock, 0)
    if (seen & LOCK_WAITERS) Atomics.notify(this.words, G.Lock, 1)
  }

  /** Changes a word that others may already rely on. */
  private set(at: number, value: number): void {
    const { words, journal } = this
    if (!this.journaled) {
      words[at] = value
      return
    }
    const noted = this.noted
    const entry = journal + 1 + noted * 2
    if (entry + 2 > journal + JOURNAL_WORDS) throw new RangeError("kernel update too large")
    words[entry] = at
    words[entry + 1] = words[at]!
    this.noted = noted + 1
    words[journal] = noted + 1
    words[at] = value
    if (this.chaos) this.chaos()
  }

  /**
   * The tables are whole here, so what came before need not be undone. Long updates, like ending a
   * process, use it after each step to keep the journal short. The lock stays held.
   */
  private savepoint(): void {
    this.noted = 0
    this.words[this.journal] = 0
  }

  /** The update is complete once the count is zero. Wakes follow the unlock. */
  commit(): void {
    this.noted = 0
    Atomics.store(this.words, this.journal, 0)
    this.chaos?.()
    this.unlock()
    this.chaos?.()
    this.flush()
  }

  private flush(): void {
    const { wakes, words } = this
    for (let i = 0; i < wakes.length; i++) {
      const at = wakes[i]!
      Atomics.add(words, at, 1)
      Atomics.notify(words, at)
      if (this.wakeWorker && at >= WORKER_BASE && at < BLOCK_BASE)
        this.wakeWorker(Math.floor((at - WORKER_BASE) / W.WORDS))
    }
    wakes.length = 0
  }

  private undo(worker: number): number {
    const { words } = this
    const journal = JOURNAL_BASE + worker * JOURNAL_WORDS
    const count = words[journal]!
    for (let left = count; left > 0; left--) {
      const entry = journal + 1 + (left - 1) * 2
      words[words[entry]!] = words[entry + 1]!
      words[journal] = left - 1
    }
    return count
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
   * Undoes an update that threw. If the throw came after the unlock, somebody else may hold the lock
   * already, and there is nothing left to undo. This may run out of stack too: then the lock stays
   * ours, and the next call finishes the job.
   */
  private abandon(): void {
    if ((Atomics.load(this.words, G.Lock) & LOCK_OWNER) === this.owner) {
      this.undo(this.worker)
      this.noted = 0
      this.unlock()
    }
    this.flush()
  }

  /** One line per process, for a hang. */
  describe(): string[] {
    const lines: string[] = [`lock ${Atomics.load(this.words, G.Lock)}`]
    for (let slot = 0; slot < MAX_PROCS; slot++) {
      if (this.proc(slot, P.State) === ProcState.Free) continue
      const fields = ["State", "Pid", "Parent", "Worker", "Kill", "Pending", "Blocked", "Caught", "Job", "Wake", "Suspended", "Critical"] as const
      lines.push(`${slot}: ${fields.map((name) => `${name} ${this.proc(slot, P[name])}`).join(", ")}`)
    }
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      const row = WORKER_BASE + worker * W.WORDS
      if (this.words[row + W.State]) lines.push(`worker ${worker}: state ${this.words[row + W.State]}, wake ${this.words[row + W.Wake]}`)
    }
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
   * update is undone and the lock passes to the caller. Then its processes end and everybody
   * looks again, because the dead Worker may have committed a change and not told anyone.
   */
  async recover(worker: number): Promise<{ heldLock: boolean; undone: number }> {
    const { words } = this
    const heldLock = (Atomics.load(words, G.Lock) & LOCK_OWNER) === worker + 1
    let undone = 0
    if (heldLock) {
      undone = this.undo(worker)
      Atomics.store(words, G.Lock, this.owner | LOCK_WAITERS)
    } else {
      await this.lockAsync()
    }
    const row = WORKER_BASE + worker * W.WORDS
    this.set(row + W.State, WorkerState.Dead)
    this.endWorkerProcesses(worker, 0)
    this.retag(QUARANTINE_TAG + worker, 0)
    this.set(row + W.Memories, 0)
    this.set(row + W.Pages, 0)
    this.set(row + W.Dropped, 0)
    words[G.Deaths]!++
    if (heldLock) words[G.LocksRecovered]!++
    if (undone) words[G.UpdatesUndone]!++
    words[G.WordsUndone]! += undone
    this.commit()
    this.wakeEveryone()
    return { heldLock, undone }
  }

  /**
   * Stops `worker` from ever changing the tables again, before anyone calls terminate(). The caller
   * holds the lock, so the Worker is not inside an update now, and it checks the mark after every
   * lock it takes. Nobody has to wait for the browser to stop it. It may still be filling blocks it
   * reserved, which happens without the lock, so those stay out of use until `recover`.
   */
  condemn(worker: number): void {
    this.take()
    this.condemnLocked(worker)
  }

  async condemnAsync(worker: number): Promise<void> {
    await this.lockAsync()
    this.condemnLocked(worker)
  }

  private condemnLocked(worker: number): void {
    this.set(WORKER_BASE + worker * W.WORDS + W.Condemned, 1)
    this.set(WORKER_BASE + worker * W.WORDS + W.State, WorkerState.Dead)
    this.endWorkerProcesses(worker, QUARANTINE_TAG + worker)
    this.commit()
    this.wakeEveryone()
  }

  /**
   * For a page that gives up the whole system. Every Worker is marked and woken, so that none sleeps
   * when terminate() comes: Chromium would keep a sleeping one for two seconds. No lock is needed,
   * because an update that is under way is finished first and nobody uses the tables afterwards.
   */
  dismissAll(): void {
    for (let worker = 0; worker < MAX_WORKERS; worker++) Atomics.store(this.words, WORKER_BASE + worker * W.WORDS + W.Condemned, 1)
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
    Atomics.notify(words, G.Lock)
    for (let slot = 0; slot < MAX_PROCS; slot++) {
      const at = PROC_BASE + slot * P.WORDS + P.Wake
      Atomics.add(words, at, 1)
      Atomics.notify(words, at)
    }
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      const at = WORKER_BASE + worker * W.WORDS + W.Wake
      Atomics.add(words, at, 1)
      Atomics.notify(words, at)
    }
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

  /** Fills a free slot. Nobody reads it until its state changes, so only the state is journaled. */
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

  /** A child of `parent` that gets the listed descriptors of `parent` as 0, 1, 2 and so on. */
  spawn(parent: number, fds: readonly number[], job: JobRequest): number {
    return this.update(() => {
      const slot = this.freeSlot()
      if (slot === NONE) return -Errno.AGAIN
      const pid = this.claim(slot, parent, 0, ProcState.Ready)
      const row = PROC_BASE + slot * P.WORDS
      for (let i = 0; i < fds.length; i++) {
        const word = this.words[PROC_BASE + parent * P.WORDS + P.Fds + fds[i]!]!
        this.words[row + P.Fds + i] = word & ~FD_CLOEXEC
        this.addRef((word & FD_FILE) - 1)
      }
      this.setJob(slot, job)
      this.dispatch(slot)
      return pid
    })
  }

  /** The child's table row. It runs in the caller's own Worker until `dispatchJob` moves it. */
  fork(parent: number): number {
    return this.update(() => {
      const { words } = this
      const slot = this.freeSlot()
      if (slot === NONE) return -Errno.AGAIN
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

  /** Gives `slot` to the most recently used idle Worker that has the module, or leaves it ready. */
  private dispatch(slot: number): boolean {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const module = words[row + P.JobModule]!
    const mask = module < LOW_BITS ? W.ModulesLow : W.ModulesHigh
    let best = NONE
    let bestUse = -1
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      const at = WORKER_BASE + worker * W.WORDS
      if (words[at + W.State] !== WorkerState.Idle) continue
      if (!(words[at + mask]! & (1 << (module % LOW_BITS)))) continue
      if (words[at + W.Used]! <= bestUse) continue
      best = worker
      bestUse = words[at + W.Used]!
    }
    if (best === NONE) {
      this.set(row + P.State, ProcState.Ready)
      this.set(row + P.Worker, NONE)
      this.wakes.push(G.Demand)
      return false
    }
    this.set(WORKER_BASE + best * W.WORDS + W.State, WorkerState.Busy)
    this.set(row + P.Worker, best)
    this.set(row + P.State, ProcState.Running)
    this.wakes.push(WORKER_BASE + best * W.WORDS + W.Wake)
    return true
  }

  /** Moves a process of this Worker to another one. */
  dispatchJob(slot: number, job: JobRequest): boolean {
    return this.update(() => {
      this.setJob(slot, job)
      return this.dispatch(slot)
    })
  }

  /** What this Worker has to run next, or NONE after marking it idle. */
  nextJob(): number {
    return this.update(() => {
      const { words } = this
      const mine = WORKER_BASE + this.worker * W.WORDS
      let ready = NONE
      for (let slot = 0; slot < MAX_PROCS; slot++) {
        const row = PROC_BASE + slot * P.WORDS
        const state = words[row + P.State]!
        if (state === ProcState.Running && words[row + P.Worker] === this.worker && words[row + P.Job]) return slot
        if (state === ProcState.Ready && ready === NONE && this.knows(words[row + P.JobModule]!)) ready = slot
      }
      if (ready === NONE) {
        if (words[mine + W.State] !== WorkerState.Idle) {
          this.set(mine + W.State, WorkerState.Idle)
          this.set(mine + W.Used, words[G.Uses]! + 1)
          this.set(G.Uses, words[G.Uses]! + 1)
        }
        this.parkedAt = Atomics.load(words, mine + W.Wake)
        return NONE
      }
      this.set(PROC_BASE + ready * P.WORDS + P.State, ProcState.Running)
      this.set(PROC_BASE + ready * P.WORDS + P.Worker, this.worker)
      this.set(mine + W.State, WorkerState.Busy)
      return ready
    })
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

  end(slot: number, status: number): void {
    if (slot < 0) throw new RangeError(`no process ${slot}`)
    this.update(() => this.endLocked(slot, status))
  }

  private endLocked(slot: number, status: number): void {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    for (let fd = 0; fd < ALL_FDS; fd++) {
      if (!words[row + P.Fds + fd]) continue
      this.closeLocked(slot, fd)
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
    else this.set(row + P.Pending, words[row + P.Pending]! | bit)
  }

  /** After a change of mask or disposition, a pending signal may now be fatal. */
  private settle(row: number): void {
    const { words } = this
    const free = words[row + P.Pending]! & ~words[row + P.Blocked]! & ~words[row + P.Caught]!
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

  critical(slot: number, change: 1 | -1): void {
    const row = PROC_BASE + slot * P.WORDS
    this.update(() => {
      this.set(row + P.Critical, Math.max(0, this.words[row + P.Critical]! + change))
      if (change < 0) this.settle(row)
    })
  }

  changeMask(slot: number, how: MaskChange, set: number): void {
    const row = PROC_BASE + slot * P.WORDS
    this.update(() => {
      const old = this.words[row + P.Blocked]!
      const next = how === MaskChange.Set ? set : how === MaskChange.Block ? old | set : old & ~set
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

  /** Sleeps until something changed since the operation that answered WOULD_BLOCK. */
  park(slot: number, spins: number, limitMs = Infinity): void {
    const { words, parkedAt } = this
    const at = PROC_BASE + slot * P.WORDS + P.Wake
    for (let i = 0; i < spins; i++) if (Atomics.load(words, at) !== parkedAt) return
    this.sleep(at, limitMs)
  }

  /**
   * With `napMs` a long sleep is cut into naps with a small allocation after each, which gives the
   * engine a moment to stop this Worker for a collection that others wait for.
   */
  /** A small allocation, where JavaScriptCore stops for a collection that waits for this Worker. */
  breathe(): void {
    this.afterNap = new ArrayBuffer(NAP_BYTES)
  }

  private sleep(at: number, limitMs: number): void {
    const { words, parkedAt, napMs } = this
    if (Atomics.load(words, G.Starving) > 0) this.onStarving?.()
    if (napMs === 0) return void Atomics.wait(words, at, parkedAt, limitMs)
    const end = performance.now() + limitMs
    for (let left = limitMs; left > 0; left = end - performance.now()) {
      if (Atomics.wait(words, at, parkedAt, Math.min(napMs, left)) !== "timed-out") return
      this.breathe()
    }
  }

  private get workerWake(): number {
    return WORKER_BASE + this.worker * W.WORDS + W.Wake
  }

  parkWorker(spins: number, limitMs = Infinity): void {
    const { words, parkedAt, workerWake } = this
    for (let i = 0; i < spins; i++) if (Atomics.load(words, workerWake) !== parkedAt) return
    this.sleep(workerWake, limitMs)
  }

  /** The same wait, but the Worker's event loop stays free. */
  async parkWorkerAsync(): Promise<void> {
    if (Atomics.load(this.words, G.Starving) > 0) this.onStarving?.()
    this.asyncWait ??= new AsyncWait(this.words, this.workerWake)
    await this.asyncWait.changed(this.parkedAt)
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

  private newFile(kind: FileKind, object: number, flags: number): number {
    const { words } = this
    for (let file = 0; file < MAX_FILES; file++) {
      const row = FILE_BASE + file * F.WORDS
      if (words[row + F.Kind] !== FileKind.Free) continue
      words[row + F.Refs] = 0
      words[row + F.Flags] = flags
      words[row + F.Object] = object
      words[row + F.Offset] = 0
      this.set(row + F.Kind, kind)
      return file
    }
    return NONE
  }

  private bind(slot: number, from: number, file: number, flags: number): number {
    const base = PROC_BASE + slot * P.WORDS + P.Fds
    for (let fd = from; fd < ALL_FDS; fd++) {
      if (this.words[base + fd]) continue
      this.set(base + fd, (file + 1) | flags)
      this.addRef(file)
      return fd
    }
    return -Errno.MFILE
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

  open(slot: number, kind: FileKind, object: number, fdFlags = 0, access = Access.Read | Access.Write, flags = 0): number {
    return this.update(() => {
      const file = this.newFile(kind, object, flags | (access << FILE_ACCESS))
      if (file === NONE) return -Errno.MFILE
      return this.bind(slot, 0, file, fdFlags)
    })
  }

  dup(slot: number, fd: number, target: number, exact: boolean, cloexec: boolean): number {
    return this.update(() => {
      const file = this.file(slot, fd)
      if (file < 0) return -Errno.BADF
      const flags = cloexec ? FD_CLOEXEC : 0
      if (!exact) return this.bind(slot, target, file, flags)
      if (target >= ALL_FDS) return -Errno.BADF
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
    const { words } = this
    const at = PROC_BASE + slot * P.WORDS + P.Fds + fd
    const row = FILE_BASE + ((words[at]! & FD_FILE) - 1) * F.WORDS
    this.set(at, 0)
    const refs = words[row + F.Refs]! - 1
    this.set(row + F.Refs, refs)
    if (refs > 0) return
    const kind = words[row + F.Kind]!
    this.set(row + F.Kind, FileKind.Free)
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
        const read = this.bind(slot, 0, this.newFile(FileKind.PipeRead, pipe, Access.Read << FILE_ACCESS), flags)
        const write = this.bind(slot, 0, this.newFile(FileKind.PipeWrite, pipe, Access.Write << FILE_ACCESS), flags)
        return [read, write] as const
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
    this.wakeWaiters(row + (kind === FileKind.PipeRead ? I.WriteWaitLow : I.ReadWaitLow))
    if (words[row + I.Readers]! + words[row + I.Writers]! > 0) return
    this.free(words[row + I.Block]!, words[row + I.Bytes]! / BLOCK_BYTES)
    this.set(row + I.State, 0)
  }

  private wakeWaiters(at: number): void {
    for (let half = 0; half < 2; half++) {
      let mask = this.words[at + half]!
      if (mask === 0) continue
      this.set(at + half, 0)
      while (mask !== 0) {
        const bit = 31 - Math.clz32(mask)
        mask &= ~(1 << bit)
        this.wakes.push(PROC_BASE + (half * LOW_BITS + bit) * P.WORDS + P.Wake)
      }
    }
  }

  private waitOn(slot: number, at: number): number {
    const word = at + (slot >= LOW_BITS ? 1 : 0)
    this.set(word, this.words[word]! | (1 << (slot % LOW_BITS)))
    return this.block(slot)
  }

  private nonblocking(file: number): boolean {
    return (this.fileWord(file, F.Flags) & FILE_FLAGS & NONBLOCK) !== 0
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
    const kind = this.fileWord(file, F.Kind)
    if (kind !== FileKind.PipeRead && kind !== FileKind.PipeWrite) return read | write
    const { words } = this
    const row = PIPE_BASE + this.fileWord(file, F.Object) * I.WORDS
    const held = (words[row + I.Head]! - words[row + I.Tail]!) | 0
    if (kind === FileKind.PipeRead) return (held > 0 ? read : 0) | (words[row + I.Writers] === 0 ? Ready.Hup : 0)
    return (words[row + I.Bytes]! - held >= PIPE_BUF ? write : 0) | (words[row + I.Readers] === 0 ? Ready.Err : 0)
  }

  private watch(slot: number, file: number): void {
    const kind = this.fileWord(file, F.Kind)
    const row = PIPE_BASE + this.fileWord(file, F.Object) * I.WORDS
    if (kind === FileKind.PipeRead) this.waitOn(slot, row + I.ReadWaitLow)
    if (kind === FileKind.PipeWrite) this.waitOn(slot, row + I.WriteWaitLow)
  }

  /** Copies up to `length` bytes into `target`. Zero is end of file. */
  readPipe(slot: number, file: number, target: Uint8Array, at: number, length: number): number {
    return this.update(() => {
      const { words, bytes } = this
      const row = PIPE_BASE + this.fileWord(file, F.Object) * I.WORDS
      const size = words[row + I.Bytes]!
      const tail = words[row + I.Tail]!
      const held = (words[row + I.Head]! - tail) | 0
      if (held === 0) {
        if (words[row + I.Writers] === 0) return 0
        return this.nonblocking(file) ? -Errno.AGAIN : this.waitOn(slot, row + I.ReadWaitLow)
      }
      const count = Math.min(held, length)
      const base = DATA_BASE + words[row + I.Block]! * BLOCK_BYTES
      const from = tail & (size - 1)
      const first = Math.min(count, size - from)
      target.set(bytes.subarray(base + from, base + from + first), at)
      if (first < count) target.set(bytes.subarray(base, base + count - first), at + first)
      this.set(row + I.Tail, (tail + count) | 0)
      if (size - held + count >= PIPE_BUF) this.wakeWaiters(row + I.WriteWaitLow)
      return count
    })
  }

  /** Writes what fits. A write of up to PIPE_BUF bytes goes in whole or not at all. */
  writePipe(slot: number, file: number, source: Uint8Array, at: number, length: number): number {
    return this.update(() => {
      const { words, bytes } = this
      const row = PIPE_BASE + this.fileWord(file, F.Object) * I.WORDS
      if (words[row + I.Readers] === 0) return -Errno.PIPE
      const size = words[row + I.Bytes]!
      const head = words[row + I.Head]!
      const room = size - ((head - words[row + I.Tail]!) | 0)
      if (room === 0 || (length <= PIPE_BUF && room < length))
        return this.nonblocking(file) ? -Errno.AGAIN : this.waitOn(slot, row + I.WriteWaitLow)
      const count = Math.min(room, length)
      const base = DATA_BASE + words[row + I.Block]! * BLOCK_BYTES
      const to = head & (size - 1)
      const first = Math.min(count, size - to)
      bytes.set(source.subarray(at, at + first), base + to)
      if (first < count) bytes.set(source.subarray(at + first, at + count), base)
      this.set(row + I.Head, (head + count) | 0)
      this.wakeWaiters(row + I.ReadWaitLow)
      return count
    })
  }

  // Checks for the tests

  /** Checks the tables while others keep working: under the lock no update is half done. */
  async auditLive(): Promise<string[]> {
    await this.lockAsync()
    const wrong = this.audit(true)
    this.unlock()
    return wrong
  }

  /** The same for an agent that may sleep. */
  auditNow(): string[] {
    this.take()
    const wrong = this.audit(true)
    this.unlock()
    return wrong
  }

  /** Makes a dead Worker's number usable again. */
  async revive(worker: number): Promise<void> {
    await this.lockAsync()
    const row = WORKER_BASE + worker * W.WORDS
    this.set(row + W.State, WorkerState.Off)
    this.set(row + W.Condemned, 0)
    this.set(row + W.ModulesLow, 0)
    this.set(row + W.ModulesHigh, 0)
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
    for (let worker = 0; worker <= MAX_WORKERS; worker++)
      if (words[JOURNAL_BASE + worker * JOURNAL_WORDS]) wrong.push(`worker ${worker} left a journal`)
    if (words[G.Lock] && !locked) wrong.push(`lock held: ${words[G.Lock]}`)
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
