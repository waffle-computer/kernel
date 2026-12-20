import type { ContextKey } from "../types.js"
import { Errno, isVfsErrnoError, VfsErrnoError, type ErrnoCode } from "../errno.js"
import type {
  FsContext,
  FsContextTable,
  StageContextRequest,
  StageContextResult,
  StageForkSlot,
} from "./process-table.js"

export interface PendingStage {
  readonly pending: true
  readonly childContextKey: ContextKey
}

export interface StageContinuation {
  readonly cancel: AbortController
  readonly task: Promise<StageContextResult>
  readonly parent: FsContext
}

/** A failed stage can be gone by collection time. Only the attachment keeps its errno. */
interface Completion {
  ready: boolean
  errno?: ErrnoCode
}

interface ForkRemainder {
  readonly slots: readonly StageForkSlot[]
  readonly next: number
}

/** One authority attachment. The record owns the suspended operation and its successful result. */
export class StageCompletions {
  private readonly entries = new Map<ContextKey, Completion>()
  private closed = false
  private forks?: {
    readonly remaining: Map<ContextKey, ForkRemainder>
    readonly unsubscribe: () => void
  }

  constructor(
    private readonly table: Pick<
      FsContextTable,
      "stageContext" | "getProcess" | "retireStagedContext" | "onContextRelease"
    >,
    private readonly wake: () => void,
  ) {}

  start(req: StageContextRequest): Promise<StageContextResult | PendingStage> {
    const ack = Promise.withResolvers<StageContextResult | PendingStage>()
    // A resolved FIFO or a pending file hands the rest of the action loop to the record. Ordinary opens
    // finish in this turn. No FIFO allocation or reservation precedes the handoff.
    const task: Promise<StageContextResult> = this.table.stageContext(req, (child, parent) => {
      if (this.closed || !child.alive || !parent.alive) throw stageGone()
      const cancel = new AbortController()
      child.continuation = { cancel, task, parent }
      const key = child.contextKey
      const entry: Completion = { ready: false }
      this.entries.set(key, entry)
      const unsubscribe = this.table.onContextRelease((released) => {
        if (released === parent.contextKey) cancel.abort()
      })
      void task.then(
        () => {
          unsubscribe()
          this.complete(key, entry)
        },
        (error: unknown) => {
          unsubscribe()
          entry.errno = isVfsErrnoError(error) ? error.errno : Errno.EIO
          // The action task has settled, so release can join it. The tombstone keeps any
          // cleanup error for keyed rollback, independently of the original action error.
          const released = () => this.complete(key, entry)
          void this.table.retireStagedContext(key).then(released, released)
        },
      )
      ack.resolve({ pending: true, childContextKey: key })
      return cancel.signal
    })
    void task.then(ack.resolve, ack.reject)
    return ack.promise
  }

  private complete(key: ContextKey, entry: Completion): void {
    if (this.entries.get(key) !== entry) return
    entry.ready = true
    this.wake()
  }

  *ready(): Iterable<ContextKey> {
    for (const [key, entry] of this.entries) {
      if (entry.ready) yield key
    }
  }

  collect(key: ContextKey): Promise<StageContextResult> {
    const entry = this.entries.get(key)
    if (!entry?.ready) throw stageGone()
    this.entries.delete(key)
    if (entry.errno !== undefined) throw new VfsErrnoError(entry.errno)
    const child = this.table.getProcess(key)
    if (!child?.continuation?.parent.alive) throw stageGone()
    const { task } = child.continuation
    child.continuation = undefined
    return task
  }

  saveFork(key: ContextKey, slots: readonly StageForkSlot[], next: number): void {
    if (this.closed || !this.table.getProcess(key)?.staged) throw stageGone()
    this.forks ??= {
      remaining: new Map(),
      unsubscribe: this.table.onContextRelease((released) => this.discardFork(released)),
    }
    this.forks.remaining.set(key, { slots, next })
  }

  forkPart(key: ContextKey, position: bigint): ForkRemainder {
    const result = this.forks?.remaining.get(key)
    if (!result || position !== BigInt(result.next)) throw stageGone()
    return result
  }

  discardFork(key: ContextKey): void {
    if (!this.forks?.remaining.delete(key) || this.forks.remaining.size) return
    this.forks.unsubscribe()
    this.forks = undefined
  }

  /** Admission is sealed and no in-flight request can leave a new continuation behind. */
  async interruptPending(): Promise<void> {
    const releases: Promise<void>[] = []
    for (const [key, entry] of this.entries) {
      if (!entry.ready) releases.push(this.table.retireStagedContext(key))
    }
    // The saved action errno and any cleanup failure still belong to collection and rollback.
    await Promise.allSettled(releases)
  }

  cancel(key: ContextKey): void {
    this.entries.delete(key)
  }

  close(): void {
    this.closed = true
    this.entries.clear()
    this.forks?.unsubscribe()
    this.forks = undefined
  }
}

function stageGone(): VfsErrnoError {
  return new VfsErrnoError(Errno.ESRCH, "Spawn stage is unavailable")
}
