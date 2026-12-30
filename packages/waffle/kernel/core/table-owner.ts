/** One participant in the shared tables. A lock belongs to a particular life of its Worker number. */
import { BrokenTables } from "./broken-tables.ts"
import type { HostCalls } from "./host-calls.ts"
import { BrokenWord } from "./shared-numbers.ts"
import { type Doing, G, Left, MAX_WORKERS, P, PROC_BASE, W, WORKER_BASE } from "../tables/layout.ts"
import type { UnderLock } from "../tables/lock.ts"
import type { KernelLayout } from "../tables/memory.ts"
import { type BellOf, Condemned } from "../tables/process.ts"
import { Tables } from "../tables/readers.ts"
import { SharedLock } from "../tables/shared-lock.ts"
import { settle } from "../tables/undo.ts"

export class TableOwner extends Tables {
  readonly mutex: SharedLock
  readonly broken: BrokenTables
  /** The caller's wake word as it was when an operation answered WOULD_BLOCK. */
  parkedAt = 0
  /** A process of this Worker may go on. */
  onWake: ((slot: number) => void) | undefined
  /** The core in Rust: it makes these changes, or answers `undefined` when TypeScript has to. The page has it only from call to call. */
  get core(): HostCalls | undefined {
    return this.ownCore ?? this.pageCore?.ready
  }
  set core(core: HostCalls | undefined) {
    this.ownCore = core
  }
  private ownCore: HostCalls | undefined
  /** In the page: what makes its core with the first call, and has none while the page has the lock. */
  pageCore:
    | {
        readonly ready: HostCalls | undefined
        /** Also while the page has the lock. */
        readonly forNotes?: Pick<HostCalls, "abandon"> | undefined
        afterDrop?(): void
      }
    | undefined
  /** Whether Rust makes changes here too. It takes a signal that waits for a thread for one that another thread has sent. */
  protected get isBesideRust(): boolean {
    return (this.ownCore ?? this.pageCore) !== undefined
  }

  constructor(
    memory: SharedArrayBuffer,
    at: KernelLayout,
    readonly worker: number,
    readonly bell?: BellOf,
  ) {
    super(memory, at)
    this.mutex = new SharedLock(
      new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT),
      worker + 1,
    )
    this.mutex.onRetired = () => {
      throw new Condemned("this Worker was told to stop")
    }
    this.broken = new BrokenTables(
      this.words,
      () => new Condemned("the kernel's tables are broken"),
    )
  }

  /** The Worker asks this once it has its Web Lock. If the page says no later, it sees that lock taken and waits for it. */
  isAllowed(birth: number): boolean {
    return Atomics.load(this.words, WORKER_BASE + this.worker * W.WORDS + W.Birth) === birth
  }
  /** Throws `Condemned` when this Worker was told to stop, as the next change would. */
  heed(): void {
    if (this.mutex.isRetired) this.mutex.onRetired()
  }

  /** Says what this Worker does now, and answers what it did before. */
  doing(what: Doing): Doing {
    const at =
      this.worker < MAX_WORKERS ? WORKER_BASE + this.worker * W.WORDS + W.Doing : G.DiskDoing
    const before = this.words[at] as Doing
    this.words[at] = what
    return before
  }

  /**
   * A busy call has not changed anything. Wait for the lock, then let the caller retry on its own. When the lock is ours, a call was cut
   * off, and so was `abandon` after it. Then Rust does that once more: only it knows what else a call of it has left to do, such as the
   * rest of an end or the news for a terminal.
   */
  awaitLock(): void {
    if (this.mutex.held() && this.rust) return this.rust.abandon()
    this.take()
    this.finishWait()
  }

  protected finishWait(): void {
    this.mutex.drop()
  }

  /** Take the lock and settle any interrupted update before reading the tables. */
  take(): void {
    if (!this.mutex.take()) return
    // An update of ours threw and even its undo ran out of stack, or this is the page, which took the lock ahead.
    // The update may have been over but for the wakes, so they stay for the end of the next one. To wake somebody for nothing does no harm.
    this.words[G.WordsUndone]! += Math.abs(this.mend())
    if (this.words[G.Broken] === BrokenWord.NONE) {
      if (this.goOnAfterCut()) this.mutex.take()
      return
    }
    // The call that was cut off has found a broken table. Nothing is changed after that.
    this.mutex.drop()
    this.broken.mustBeWhole()
  }
  protected mend(): number {
    return settle(this.words, this.at)
  }
  /** Also while the page has the lock. */
  private get rust(): Pick<HostCalls, "abandon"> | undefined {
    return this.ownCore ?? this.pageCore?.forNotes
  }
  /**
   * The lock was ours already. A process that is half ended was left by a call that was cut off, as was `abandon` after it, and only Rust
   * can go on with that. Then this gives the lock back and answers true. A page that has taken the lock ahead for several changes keeps
   * it: no process is half ended between two of them.
   */
  private goOnAfterCut(): boolean {
    const rust = this.isHalfEnded() ? this.rust : undefined
    rust?.abandon()
    return rust !== undefined
  }
  private isHalfEnded(): boolean {
    const end = PROC_BASE + this.words[G.ProcHigh]! * P.WORDS
    for (let row = PROC_BASE; row < end; row += P.WORDS)
      if (this.words[row + P.FirstLeft] === Left.AllThreads) return true
    return false
  }

  /** The same for a change that takes the lock by itself, see `SharedLock.whenFree`. Rust makes it, if it can. */
  whenFree<T>(change: UnderLock<T>): Promise<T>
  whenFree<T>(
    change: UnderLock<T>,
    limitMs?: number,
    isPointless?: () => boolean,
  ): Promise<T | undefined>
  whenFree<T>(
    change: UnderLock<T>,
    limitMs?: number,
    isPointless?: () => boolean,
  ): Promise<T | undefined> {
    return this.mutex.whenFree(change, limitMs, isPointless)
  }

  /** The page keeps an eye on this word, and then starts `missingWorkers` up to its limit. */
  demandWorker(): void {
    if (this.core?.demandWorker()) return
    Atomics.add(this.words, G.Demand, 1)
    Atomics.notify(this.words, G.Demand)
  }
}
