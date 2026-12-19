import type { AttachedLaneState, RequestSnapshot } from "./dispatcher-state.js"
import { DOWNLOAD_SHIFT, LaneCancel, WORD_CANCEL } from "./lane-layout.js"
import type { LazyPathLookup } from "./kernel-lazy-paths.js"
import type { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import { ContentPending, pendingKey } from "../shared/pending.js"
import type { PendingFile } from "../types.js"
const unavailable = () => new VfsErrnoError(Errno.EIO, "Pending content unavailable")

/** A waiter owns one page request across namespace changes. Rewalk on every change,
 * including a rename, truncation or fill by somebody other than the handler. */
class PendingWait {
  private change?: ReturnType<typeof Promise.withResolvers<void>>
  private controller: AbortController | undefined
  private key: string | undefined
  private failure: Error | undefined
  private readonly wake = () => {
    this.change?.resolve()
    this.change = undefined
  }

  constructor(
    private readonly engine: VfsEngine,
    private readonly registry: LazyPathLookup,
    private readonly cancelErrno: ErrnoCode,
  ) {}

  close(): void {
    this.controller?.abort()
  }

  async retry<T>(attempt: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    const unsubscribe = this.engine.onNamespaceChange(this.wake)
    signal?.addEventListener("abort", this.wake)
    try {
      return await this.run(attempt, signal)
    } finally {
      unsubscribe()
      signal?.removeEventListener("abort", this.wake)
    }
  }

  private async run<T>(attempt: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    // Subscribe before repeating the walk so a change during the first attempt cannot be lost.
    for (;;) {
      if (signal?.aborted) throw new VfsErrnoError(this.cancelErrno, "Download interrupted")
      const failure = this.failure
      this.change = Promise.withResolvers<void>()
      try {
        return await attempt()
      } catch (error) {
        if (!(error instanceof ContentPending)) throw error
        await this.wait(error.file, failure)
      }
    }
  }

  private wait(file: PendingFile, failure: Error | undefined): Promise<void> | undefined {
    // A fill, replacement or cancellation may have won while the lookup returned.
    const change = this.change
    if (!change) return
    const key = pendingKey(file)
    if (key !== this.key) this.request(file, key)
    if (failure && this.failure === failure) throw failure
    return change.promise
  }

  private request(file: PendingFile, key: string): void {
    if (!this.registry.servePending) throw unavailable()
    this.controller?.abort()
    const controller = new AbortController()
    this.controller = controller
    this.key = key
    this.failure = undefined
    const complete = (error?: unknown) => {
      if (controller.signal.aborted) return
      // Even a failed handler may have raced replacement. Only fail if the next walk still
      // needs this file. Successful return with no fill is also an I/O error.
      this.failure =
        error instanceof VfsErrnoError && error.errno !== Errno.ENOENT ? error : unavailable()
      this.wake()
    }
    void this.registry.servePending(file, controller.signal).then(() => complete(), complete)
  }
}

export function withPendingContent<T>(
  engine: VfsEngine,
  registry: LazyPathLookup | undefined,
  signal: AbortSignal | undefined | (() => AbortSignal | undefined),
  cancelErrno: ErrnoCode,
  attempt: () => Promise<T>,
  lane?: LaneDownloads,
): Promise<T> {
  return attempt().catch((error: unknown) => {
    if (!(error instanceof ContentPending)) throw error
    if (!registry) throw unavailable()
    const waiter = lane?.acquire(engine, registry) ?? new PendingWait(engine, registry, cancelErrno)
    const retry = waiter.retry(attempt, typeof signal === "function" ? signal() : signal)
    return lane ? retry : retry.finally(() => waiter.close())
  })
}
/** Bound the downloads one attachment may hold while running nested handlers. */
const MAX_SUSPENDED_DOWNLOADS = 64
/** One guest lane. A handler can make its own VFS calls after the original request
 * withdraws. Only the download survives, never the descriptor or the caller's grants. */
export class LaneDownloads {
  private readonly suspended = new Map<number, PendingWait>()
  private active: PendingWait | undefined

  resume(req: RequestSnapshot): RequestSnapshot {
    const key = Number(req.arg2 >> DOWNLOAD_SHIFT)
    if (!key) return req
    this.active = this.suspended.get(key)
    if (!this.active) throw new VfsErrnoError(Errno.EINVAL, "Unknown download")
    this.suspended.delete(key)
    return { ...req, arg2: BigInt.asUintN(Number(DOWNLOAD_SHIFT), req.arg2) }
  }

  acquire(engine: VfsEngine, registry: LazyPathLookup): PendingWait {
    this.active ??= new PendingWait(engine, registry, Errno.EINTR)
    return this.active
  }

  withdraw(state: AttachedLaneState, error: unknown): boolean {
    if (!this.active || !state.cancelController?.signal.aborted || state.detached) return false
    if (!(error instanceof VfsErrnoError) || error.errno !== Errno.EINTR) return false
    if (Atomics.load(state.view.ctrl, WORD_CANCEL) !== LaneCancel.WITHDRAW) return false
    if (this.suspended.size >= MAX_SUSPENDED_DOWNLOADS) return false
    this.suspended.set(state.activeIncarnation, this.active)
    this.active = undefined
    return true
  }

  endRequest(): void {
    this.active?.close()
    this.active = undefined
  }

  drop(key: number): void {
    this.suspended.get(key)?.close()
    this.suspended.delete(key)
  }

  close(): void {
    this.endRequest()
    for (const wait of this.suspended.values()) wait.close()
    this.suspended.clear()
  }
}
