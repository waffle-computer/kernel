/** One participant in the shared tables. A lock belongs to a particular life of its Worker number. */
import { KernelError } from "../../tables/kernel-error.ts"
import { BrokenTables } from "../broken-tables.ts"
import type { HostCalls } from "../host-calls.ts"
import { BrokenWord } from "../shared-numbers.ts"
import { type Doing, Errno, G, MAX_WORKERS, W, WORKER_BASE } from "../../tables/layout.ts"
import type { UnderLock } from "../../tables/lock.ts"
import type { KernelLayout } from "../../tables/memory.ts"
import { type BellOf, Condemned } from "../../tables/process.ts"
import { retryIfHeld } from "./held.ts"
import { Tables } from "../../tables/readers.ts"
import { SharedLock } from "../../tables/shared-lock.ts"
import { settle } from "../../tables/undo.ts"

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
    if (this.words[G.Broken] === BrokenWord.NONE) return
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

  /**
   * Throws `LockTaken` when the page has the lock itself, see `retryIfHeld`: a call through the page must not take it back from an update
   * still in progress.
   */
  mustNotHold(what: string): void {
    retryIfHeld({ kernel: this, forNotes: this.rust }, what)
  }
  private recoveryCore(): HostCalls {
    const core = this.core
    if (core) return core
    this.mustNotHold("recover a Worker")
    throw new KernelError(Errno.NOMEM, "no core to recover a Worker")
  }

  condemn(worker: number): void {
    if (!this.recoveryCore().condemn(worker))
      throw new KernelError(Errno.IO, "cannot stop a Worker")
  }

  /** Once death is certain, the old lock must be taken over before anyone waits for it. */
  async recover(
    worker: number,
    isPointless?: () => boolean,
  ): Promise<{ heldLock: boolean; undone: number }> {
    let taken = false
    let undone: number | undefined
    await this.whenFree(
      () => {
        const core = this.recoveryCore()
        if (!taken) {
          undone = core.takeOver(worker)
          taken = true
        }
        return core.bury(worker)
      },
      Infinity,
      isPointless,
    )
    // A retry after lock contention must not try to take the old lock again.
    while (await this.whenFree(() => this.recoveryCore().reapStep(), Infinity, isPointless)) {}
    return { heldLock: undone !== undefined, undone: undone ?? 0 }
  }

  async revive(worker: number, isPointless?: () => boolean): Promise<void> {
    await this.whenFree(
      () => {
        if (!this.recoveryCore().revive(worker))
          throw new KernelError(Errno.IO, "cannot reuse a Worker number")
      },
      Infinity,
      isPointless,
    )
  }

  /** The disk Worker has provably stopped. What it was bringing or taking away is nobody's, or is all there. */
  async loseDisk(isPointless?: () => boolean): Promise<void> {
    await this.whenFree(
      () => {
        if (!this.recoveryCore().loseDisk())
          throw new KernelError(Errno.IO, "cannot give up the disk Worker's work")
      },
      Infinity,
      isPointless,
    )
  }

  async endDiskWaits(isPointless?: () => boolean): Promise<void> {
    await this.whenFree(
      () => {
        if (!this.recoveryCore().endDiskWaits())
          throw new KernelError(Errno.IO, "cannot wake disk waiters")
      },
      Infinity,
      isPointless,
    )
  }
}
