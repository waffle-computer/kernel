import { Errno, VfsErrnoError } from "../errno.js"
import { StorageUnavailableError, UnretiredCatalogWorkerError, VfsError } from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import { DriverKind, StorageBackend } from "../types.js"
import { OpfsIoKind } from "./opfs-layout.js"
import { abortError } from "./opfs-probe.js"
import { OpfsIoErrorCode, opfsIoError, type OpfsIoFailure } from "./opfs-io-errors.js"
import type { OpfsIoRequest, OpfsIoResponse } from "./opfs-io-worker.js"
import type { StorageCallCount, StorageCallCounter } from "./storage-calls.js"
import {
  DEFAULT_HANDOFF_TIMEOUT_MS,
  DEFAULT_RUNTIME_OPFS_HANDLES,
  MAX_RUNTIME_OPFS_HANDLES,
  META_ONLY_OPFS_HANDLES,
  MIN_RUNTIME_OPFS_HANDLES,
  OPFS_QUEUE_WAIT_MS,
  OpfsMessage,
  type OpfsTrim,
  type OpfsTrimReply,
} from "./opfs-messages.js"
import type { KernelWorkerMountConfig, OpfsLease, OpfsOffer } from "../worker/protocol.js"
import { LifetimeAnchors, lifetimeLocks } from "../../core/lifetime.js"
import { postSendsOrThrows } from "../../core/worker-post.js"
import { objectFreeze } from "../../proc/intrinsics/core.js"
import {
  bunWorkers,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"

const QUOTA_EXCEEDED_ERROR = "QuotaExceededError"

function isQuotaExceededError(error: unknown): boolean {
  return error instanceof DOMException && error.name === QUOTA_EXCEEDED_ERROR
}

/** Whether the host worker's exit was observed, could not be proven, or is still undecided. */
const ExitOutcome = objectFreeze({
  PENDING: "pending",
  EXITED: "exited",
  UNPROVABLE: "unprovable",
})
type ExitOutcome = (typeof ExitOutcome)[keyof typeof ExitOutcome]

/** The page's OPFS I/O Worker and the channels handed to the kernel. */
export interface PageOpfsIo {
  readonly mount: { readonly opfsPort: MessagePort; readonly opfsControl: MessagePort }
  /**
   * Request termination; throws synchronously if `terminate()` throws so disposal can retry.
   * Resolves once exit is proven (or returns synchronously when already exited or never attached).
   * Pass `notifyKernel = false` when no kernel Worker owns `mount.opfsControl` so its peer closes
   * immediately.
   */
  stop(notifyKernel?: boolean): void | Promise<void>
  /**
   * Settles once a stop the kernel asked for threw. The kernel then answers nothing more until
   * the page confirms a retry.
   */
  readonly retireFailed: Promise<void>
  trim(cap: number, timeout: number): Promise<OpfsTrimReply>
  readonly stopping: boolean
  /** A requested stop still waits for its proof of exit, which can still come. */
  readonly exiting: boolean
  /** It was stopped, and no proof of its exit can come any more: its handles stay reserved. */
  readonly unproven: boolean
  readonly storageUnavailable: boolean
}

/**
 * Page-owned OPFS I/O Worker with exit proof: `"retired"` is sent to the kernel only once the
 * Worker has actually exited (anchors in browsers, trusted `close` in Bun) or when it never
 * received its I/O port and therefore holds no workspace handles.
 */
class PageOpfsWorker implements PageOpfsIo {
  readonly mount: { readonly opfsPort: MessagePort; readonly opfsControl: MessagePort }
  readonly retireFailed: Promise<void>
  private readonly trims: MessageChannel
  private finishTrim?: (ok: boolean) => void
  private readonly io: MessageChannel
  private readonly control: MessageChannel
  private readonly retireFailedSignal = Promise.withResolvers<void>()
  private readonly target: Worker
  private readonly storageCalls: StorageCallCount | undefined
  private worker: Worker | undefined
  private portAttached = false
  private lifetimeLost = false
  private unavailable = false
  private stopRequested = false
  private retiredSent = false
  private watchingClose = false
  private exitOutcome: ExitOutcome = ExitOutcome.PENDING
  private exitWait: ReturnType<typeof Promise.withResolvers<void>> | undefined
  private exitWatch: { readonly lifetime: LifetimeAnchors; ready: boolean } | undefined

  constructor(
    source: OpfsSource,
    private readonly onExit?: () => void,
    /** A stop was requested, or its exit can no longer be proven. */
    private readonly onStopping?: () => void,
  ) {
    this.storageCalls = source.storageCalls?.add()
    try {
      this.target = launch(source)
    } catch (error) {
      this.storageCalls?.release()
      throw error
    }
    this.worker = this.target
    this.trims = new MessageChannelConstructor()
    this.io = new MessageChannelConstructor()
    this.control = new MessageChannelConstructor()
    this.retireFailed = this.retireFailedSignal.promise
    this.mount = { opfsPort: this.io.port1, opfsControl: this.control.port2 }
  }

  get stopping(): boolean {
    return this.stopRequested || this.exitOutcome !== ExitOutcome.PENDING
  }

  get exiting(): boolean {
    return this.exitWait !== undefined && this.exitOutcome === ExitOutcome.PENDING
  }

  get unproven(): boolean {
    return this.worker === undefined && this.exitOutcome === ExitOutcome.UNPROVABLE
  }

  get storageUnavailable(): boolean {
    return this.unavailable
  }

  trim(newCap: number, timeout: number): Promise<OpfsTrimReply> {
    if (this.stopping) return Promise.resolve(false)
    const result = Promise.withResolvers<OpfsTrimReply>()
    this.finishTrim = result.resolve
    this.trims.port1.onmessage = ({ data }: MessageEvent<unknown>) =>
      result.resolve(data === OpfsMessage.TRIM_DEFERRED ? data : data === true)
    const timer = setTimeout(() => result.resolve(false), timeout)
    try {
      this.trims.port1.postMessage({ type: OpfsMessage.TRIM_HANDLES, newCap } satisfies OpfsTrim)
    } catch {
      result.resolve(false)
    }
    return result.promise.finally(() => {
      this.trims.port1.onmessage = null
      this.finishTrim = undefined
      clearTimeout(timer)
    })
  }

  readonly stop = (notifyKernel = true): void | Promise<void> => {
    if (!notifyKernel && !this.retiredSent) {
      this.retiredSent = true
      this.control.port1.close()
    }
    const retiring = this.worker
    if (retiring) this.requestStop(retiring)
    if (this.exitOutcome === ExitOutcome.EXITED) return
    if (!this.exitWait) {
      this.exitWait = Promise.withResolvers<void>()
      void this.exitWait.promise.catch(() => {})
      if (this.exitOutcome === ExitOutcome.UNPROVABLE)
        this.exitWait.reject(new Error("OPFS I/O Worker exit is unproven"))
    }
    return this.exitWait.promise
  }

  private stopListening(worker: Worker): void {
    worker.removeEventListener("error", this.onWorkerError)
    worker.removeEventListener("messageerror", this.onWorkerError)
    worker.removeEventListener("message", this.onLifetimeReply)
  }

  private requestStop(retiring: Worker): void {
    // A synchronous close is intentional. If termination throws, keep the Worker for retry
    // and its full grant out of the trim candidates until exit is proven.
    this.finishTrim?.(false)
    this.stopRequested = true
    this.onStopping?.()
    if (!this.portAttached) {
      // A Worker can identify itself before the port transfer fails. Keep watching its
      // anchors or trusted close in case terminate throws and it exits before the retry.
      this.stopListening(retiring)
      if (this.exitWatch?.ready) this.exitWatch.lifetime.expectExit()
      else this.releaseWatch()
      this.trims.port1.close()
      this.trims.port2.close()
      this.io.port2.close()
      // Nothing holds the count, even if this Worker outlives a refused stop.
      this.storageCalls?.release()
    }
    const stopped = retiring.terminate()
    this.worker = undefined
    if (!this.portAttached) {
      // The Worker never received `attach-port`, so it holds no workspace handles.
      if (this.watchingClose) retiring.removeEventListener("close", this.onClose)
      this.markExited()
      this.confirmRetired()
      return
    }
    this.stopListening(retiring)
    if (this.exitOutcome === ExitOutcome.EXITED) {
      this.confirmRetired()
      return
    }
    if (this.watchingClose) return
    if (this.exitWatch?.ready) {
      this.exitWatch.lifetime.expectExit(stopped)
      return
    }
    this.markUnprovable()
  }

  /** Register the Worker for shutdown before installing listeners or posting its first message. */
  start(explicitLocks?: LockManager): void {
    const worker = this.target
    this.control.port1.onmessage = this.onControlMessage
    worker.addEventListener("error", this.onWorkerError)
    worker.addEventListener("messageerror", this.onWorkerError)
    const locks = explicitLocks ?? (bunWorkers ? undefined : lifetimeLocks())
    if (!locks && bunWorkers) {
      this.watchingClose = true
      worker.addEventListener("close", this.onClose)
      this.attachPort(worker)
      return
    }
    if (!locks) {
      throw new StorageUnavailableError(
        "Web Locks API is unavailable for OPFS worker lifetime proof",
      )
    }
    const lifetime = new LifetimeAnchors(locks, "waffle-opfs-io")
    this.exitWatch = { lifetime, ready: false }
    worker.addEventListener("message", this.onLifetimeReply)
    worker.postMessage({
      type: WorkerLifetimeType.HOLD,
      arm: lifetime.arm,
    } satisfies HoldWorkerLifetime)
  }

  private attachPort(worker: Worker): void {
    if (this.portAttached || this.stopRequested || this.worker !== worker) return
    const { port2: port } = this.io
    const { port2: trims } = this.trims
    const storageCalls = this.storageCalls?.buffer
    const message = { type: OpfsMessage.ATTACH, port, trims, storageCalls }
    const send = worker.postMessage
    const sendsOrThrows = postSendsOrThrows(send)
    // An embedder's post can send, then throw or have an error event stop this Worker before it
    // returns. Only the exit then shows the Worker let go.
    if (!sendsOrThrows) this.markAttached()
    Reflect.apply(send, worker, [message, [port, trims]])
    if (sendsOrThrows) this.markAttached()
  }

  /** The Worker has, or may have, the ports and the count. */
  private markAttached(): void {
    this.portAttached = true
    this.storageCalls?.posted()
  }

  private readonly onControlMessage = (event: MessageEvent<string>): void => {
    if (event.data !== OpfsMessage.RETIRE) return
    try {
      void this.stop()?.catch(() => {})
    } catch {
      this.retireFailedSignal.resolve()
    }
  }

  private readonly onClose = (event: Event): void => {
    if (!event.isTrusted) return
    this.target.removeEventListener("close", this.onClose)
    this.markExited()
    if (!this.stopRequested) this.reportLoss()
  }

  private readonly onLifetimeReply = (event: MessageEvent<WorkerLifetimeReply>): void => {
    const data = event.data
    const watch = this.exitWatch
    if (
      !data ||
      data.type !== WorkerLifetimeType.REPORT ||
      !watch ||
      watch.lifetime.arm.exit !== data.name
    )
      return
    if (watch.ready) return
    if (!data.client) {
      this.lifetimeLost = true
      this.reportLoss(data.denied === true)
      return
    }
    watch.ready = true
    watch.lifetime.identify(data.client)
    watch.lifetime.awaitExit(
      () => {
        this.markExited()
        if (!this.stopRequested) this.reportLoss()
      },
      () => {
        this.lifetimeLost = true
        if (this.portAttached) this.markUnprovable()
        else this.releaseWatch()
        if (!this.stopRequested) this.reportLoss()
      },
      false,
    )
    if (!this.worker || this.lifetimeLost || this.exitOutcome !== ExitOutcome.PENDING) return
    try {
      this.attachPort(this.worker)
    } catch {
      this.reportLoss()
    }
  }

  private readonly onWorkerError = (): void => {
    this.reportLoss(false)
  }

  private readonly reportLoss = (unavailable = false): void => {
    if (unavailable) this.unavailable = true
    if (!this.worker) return
    this.control.port1.postMessage(unavailable ? OpfsMessage.UNAVAILABLE : OpfsMessage.LOST)
    try {
      void this.stop()?.catch(() => {})
    } catch {
      this.retireFailedSignal.resolve()
    }
  }

  private confirmRetired(): void {
    if (this.retiredSent) return
    this.retiredSent = true
    // The kernel keeps a workspace lock until this confirms the stop, and with it every handle.
    this.control.port1.postMessage(OpfsMessage.RETIRED)
    this.control.port1.close()
  }

  private releaseWatch(): void {
    this.exitWatch?.lifetime.release()
    this.exitWatch = undefined
  }

  private markExited(): void {
    if (this.exitOutcome === ExitOutcome.EXITED) return
    this.exitOutcome = ExitOutcome.EXITED
    // A failed attachment can still have a stop retry pending when exit arrives.
    if (this.stopRequested && !this.portAttached) this.worker = undefined
    this.trims.port1.close()
    this.storageCalls?.release()
    this.onExit?.()
    this.releaseWatch()
    if (this.stopRequested) this.confirmRetired()
    this.exitWait?.resolve()
  }

  private markUnprovable(): void {
    if (this.exitOutcome === ExitOutcome.EXITED) return
    if (this.exitOutcome === ExitOutcome.PENDING) {
      this.exitOutcome = ExitOutcome.UNPROVABLE
      this.storageCalls?.unproven()
      this.releaseWatch()
      this.exitWait?.reject(new Error("OPFS I/O Worker exit is unproven"))
      this.onStopping?.()
    }
    if (this.stopRequested) this.refuseRetired()
  }

  /** The kernel stops waiting for the stop it asked for, and keeps the workspace lock. */
  private refuseRetired(): void {
    if (this.retiredSent) return
    this.retiredSent = true
    this.control.port1.postMessage(OpfsMessage.UNPROVEN)
    this.control.port1.close()
  }
}

/** Direct callers supply their own Worker and retain it if startup and cleanup both throw. */
export function createPageOpfsIo(worker: Worker, locks?: LockManager): PageOpfsIo {
  const io = new PageOpfsWorker({ opfsIo: () => worker })
  try {
    io.start(locks)
    return io
  } catch (error) {
    io.mount.opfsPort.close()
    io.mount.opfsControl.close()
    void io.stop(false)?.catch(() => {})
    throw error
  }
}

export interface OpfsSource {
  readonly worker?: string | URL | (() => Worker)
  readonly opfsIo?: () => Worker
  readonly limit?: number
  readonly locks?: LockManager
  /** Counts the settled storage calls of each Worker this source starts. */
  readonly storageCalls?: StorageCallCounter
  /** Reclaims a speculative Worker slot on `QuotaExceededError`; resolves true if a slot freed. */
  readonly reclaimWorkerSlot?: () => Promise<boolean>
}

export interface OpfsCatalogWorkerClient {
  writeSlot(slot: 0 | 1, bytes: Uint8Array): Promise<void>
  flushSlot(slot: 0 | 1, expectedBytes: Uint8Array): Promise<void>
}

function launch({ worker, opfsIo }: OpfsSource): Worker {
  if (opfsIo) return opfsIo()
  if (typeof worker === "function")
    throw new VfsError(
      VfsErrorCode.InvalidVfsSettings,
      StorageBackend.OPFS,
      "An OPFS runtime with a workers.fs factory requires a workers.opfsIo factory",
    )
  if (worker === undefined)
    return new Worker(new URL("../../browser/opfs-io-worker.ts", import.meta.url), {
      type: "module",
      name: "waffle-opfs-io",
    })
  const resolved =
    typeof worker === "string"
      ? new URL(worker, globalThis.location?.href ?? import.meta.url)
      : worker
  return new Worker(new URL("#opfs-io", resolved), { type: "module", name: "waffle-opfs-io" })
}

function checkLimit(limit: number): void {
  if (
    !Number.isInteger(limit) ||
    limit < MIN_RUNTIME_OPFS_HANDLES ||
    limit > MAX_RUNTIME_OPFS_HANDLES
  )
    throw new VfsErrnoError(
      Errno.EINVAL,
      "Runtime OPFS handle budget must be an integer in [2, 64]",
    )
}

interface Volume {
  readonly owner: OpfsOwner
  readonly io: PageOpfsIo
  cap: number
  pinned: boolean
  accepted: boolean
}

const CATALOG_HANDLE = 1
const CATALOG_RETIRE_RETRY_INITIAL_MS = 10
const CATALOG_RETIRE_RETRY_MAX_MS = 250

interface RetiringCatalogWorker {
  readonly io: PageOpfsWorker
  readonly resolve: () => void
  readonly done: Promise<void>
  retryDelayMs: number
  timer?: ReturnType<typeof setTimeout>
}

/** Too few handles now, but some are on their way back. Only `borrow()` sees it. */
class HandlesReturning extends Error {
  constructor(
    /** The host's `changes` when the request found too few. */
    readonly changes: number,
  ) {
    super("OPFS handles are on their way back")
  }
}

/** The `changes` a request that can wait saw. Any other failure is the request's own. */
function changesSeen(error: unknown): number {
  if (error instanceof HandlesReturning) return error.changes
  throw error
}

/** Whether `volume` can still be given handles for `owner`. */
function assertGrantable(owner: OpfsOwner, { io, cap }: Volume): void {
  if (io.storageUnavailable) throw new StorageUnavailableError("OPFS storage is unavailable")
  if (owner.stopped) throw new VfsErrnoError(Errno.ECANCELED, "OPFS owner stopped")
  if (cap || io.stopping) throw new VfsErrnoError(Errno.EIO, "OPFS worker unavailable")
}

const CATALOG_WRITE_CANCELLED = "Catalog write cancelled"

/** What ends a catalog write's wait for its handle early. Neither interrupts a write that has it. */
interface CatalogBorrower {
  readonly owner?: OpfsOwner
  readonly signal?: AbortSignal
}

function assertWaiting({ owner, signal }: CatalogBorrower): void {
  if (owner?.stopped) throw new VfsErrnoError(Errno.ECANCELED, "OPFS owner stopped")
  if (signal?.aborted) throw abortError(signal, CATALOG_WRITE_CANCELLED)
}

/** All accounting, including exit callbacks and transient catalog writes, uses this queue. */
export class OpfsIoHost {
  private queue = Promise.resolve()
  private locked = false
  private nextOwner = 0
  private nextLease = 0
  private readonly volumes = new Set<Volume>()
  private catalog = 0
  private retiringCatalog: RetiringCatalogWorker | undefined
  /** Counts everything that can end a wait for handles, so that a waiter misses none. */
  private changes = 0
  private readonly waiters = new Set<() => void>()

  constructor(
    private limit = DEFAULT_RUNTIME_OPFS_HANDLES,
    private readonly trimTimeout = OPFS_QUEUE_WAIT_MS,
    /**
     * How long each sync handle the page opens waits for another handle on its file to let go, and
     * a request for handles waits for those on their way back.
     */
    readonly handoffMs = DEFAULT_HANDOFF_TIMEOUT_MS,
  ) {
    checkLimit(limit)
  }

  configure(limit: number): void {
    checkLimit(limit)
    if (this.locked) throw new VfsErrnoError(Errno.EBUSY, "OPFS handle budget already in use")
    this.limit = limit
    this.locked = true
  }

  owner(source: OpfsSource = {}): OpfsOwner {
    if (source.limit !== undefined) checkLimit(source.limit)
    return new OpfsOwner(this, ++this.nextOwner, source)
  }

  get reservedHandles(): number {
    let count = this.catalog
    for (const volume of this.volumes) count += volume.cap
    return count
  }

  private serialize<T>(step: () => T | Promise<T>): Promise<T> {
    const result = this.queue.then(step)
    this.queue = result.then(
      () => {},
      () => {},
    )
    return result
  }

  /**
   * Handles came back, or can no longer come back, or a request that may be waiting for them was
   * aborted or lost its owner or volume: every waiting request looks again.
   */
  readonly changed = (): void => {
    this.changes++
    for (const wake of this.waiters) wake()
  }

  /**
   * Run `take` in the queue. While it finds too few handles but some are on their way back, wait
   * for a change and run it again, for at most the handoff budget. The wait leaves the queue free:
   * a catalog write returns its permit there.
   */
  private async borrow<T>(take: () => Promise<T>): Promise<T> {
    const deadline = performance.now() + this.handoffMs
    while (true) {
      const attempt = await this.serialize(take).then(
        (value) => ({ value }),
        (error: unknown) => ({ seen: changesSeen(error) }),
      )
      if ("value" in attempt) return attempt.value
      if (!(await this.changeAfter(attempt.seen, deadline))) throw this.limitExceeded()
    }
  }

  /** Wait for a change after the `seen` ones. False when `deadline` passes first. */
  private async changeAfter(seen: number, deadline: number): Promise<boolean> {
    const left = deadline - performance.now()
    if (left <= 0) return false
    if (this.changes !== seen) return true
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const wake = () => resolve(true)
    const timer = setTimeout(resolve, left, false)
    this.waiters.add(wake)
    try {
      return await promise
    } finally {
      clearTimeout(timer)
      this.waiters.delete(wake)
    }
  }

  /**
   * An abort answers the caller at once, while a trim it waited for finishes in the queue. The
   * queue step that takes the handle also ends the listening, so an aborted request never has it.
   */
  private async borrowCatalogHandle(borrower: CatalogBorrower = {}): Promise<void> {
    this.locked = true
    assertWaiting(borrower)
    const { signal } = borrower
    const aborted = Promise.withResolvers<void>()
    const onAbort = (): void => {
      this.changed()
      aborted.reject(abortError(signal!, CATALOG_WRITE_CANCELLED))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    const borrowed = this.borrow(async () => {
      assertWaiting(borrower)
      await this.retryRetiringCatalogLocked()
      if (this.catalog) throw new VfsErrnoError(Errno.EBUSY, "Catalog handle already in use")
      await this.makeRoom(CATALOG_HANDLE)
      assertWaiting(borrower)
      this.catalog = CATALOG_HANDLE
      signal?.removeEventListener("abort", onAbort)
    })
    try {
      await Promise.race([borrowed, aborted.promise])
    } finally {
      signal?.removeEventListener("abort", onAbort)
    }
  }

  /** The catalog Worker is gone: its permit is free, unless its retirement still holds it. */
  private returnCatalogHandle(): Promise<void> {
    return this.serialize(() => {
      if (this.retiringCatalog) return
      this.catalog = 0
      this.changed()
    })
  }

  /**
   * Retry retirement of any catalog OPFS I/O Worker whose previous stop failed or remained
   * unproven. Keeps the catalog handle permit charged until exit is verified.
   */
  retirePendingCatalog(): Promise<void> {
    if (!this.retiringCatalog) return Promise.resolve()
    return this.serialize(() => this.retryRetiringCatalogLocked())
  }

  private async retryRetiringCatalogLocked(): Promise<void> {
    const pending = this.retiringCatalog
    if (!pending) return
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer)
      pending.timer = undefined
    }
    try {
      await pending.io.stop(false)
    } catch (error) {
      if (this.retiringCatalog === pending) {
        pending.retryDelayMs = Math.min(pending.retryDelayMs * 2, CATALOG_RETIRE_RETRY_MAX_MS)
        this.scheduleCatalogRetirementRetry(pending)
      }
      throw error
    }
    this.completeCatalogRetirement(pending.io)
  }

  /** A Worker whose exit can no longer be proven gets no retry: its lock and permit stay held. */
  private scheduleCatalogRetirementRetry(pending: RetiringCatalogWorker): void {
    if (this.retiringCatalog !== pending || pending.timer !== undefined) return
    if (pending.io.unproven) return
    const timer = setTimeout(() => {
      pending.timer = undefined
      if (this.retiringCatalog !== pending) return
      void this.serialize(() => this.retryRetiringCatalogLocked()).catch(() => undefined)
    }, pending.retryDelayMs)
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      ;(timer as { unref(): void }).unref()
    }
    pending.timer = timer
  }

  private completeCatalogRetirement(io: PageOpfsWorker): void {
    if (this.retiringCatalog?.io !== io) return
    const pending = this.retiringCatalog
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer)
      pending.timer = undefined
    }
    this.retiringCatalog = undefined
    this.catalog = 0
    this.changed()
    pending.resolve()
  }

  /** Origin catalog writes are exclusive. Release only once the writer has closed its handle. */
  async withCatalogHandle<T>(write: () => Promise<T>): Promise<T> {
    await this.borrowCatalogHandle()
    try {
      return await write()
    } finally {
      await this.returnCatalogHandle()
    }
  }

  /**
   * Run a catalog transaction on one transient OPFS I/O Worker under the host's catalog handle
   * permit, keeping both the permit and caller's catalog lock held until worker exit is proven.
   * `borrower` can end only the wait for the permit: a transaction that has it runs to its end.
   */
  async withCatalogWorker<T>(
    run: (client: OpfsCatalogWorkerClient) => Promise<T>,
    source: OpfsSource = {},
    borrower?: CatalogBorrower,
  ): Promise<T> {
    await this.borrowCatalogHandle(borrower)
    let workerExited = false
    let worker: PageOpfsWorker
    const onExit = () => {
      workerExited = true
      this.completeCatalogRetirement(worker)
    }
    try {
      worker = await createPageOpfsWorker(source, onExit, () => assertWaiting(borrower ?? {}))
    } catch (error) {
      await this.returnCatalogHandle()
      throw error
    }
    let result: T | undefined
    let runError: unknown
    let hasRunError = false
    try {
      worker.start(source.locks)
      result = await runOnCatalogWorker(worker, this.trimTimeout, this.handoffMs, run)
    } catch (error) {
      runError = error
      hasRunError = true
    }
    worker.mount.opfsPort.close()
    worker.mount.opfsControl.close()
    try {
      await worker.stop(false)
    } catch (stopError) {
      if (!workerExited) {
        const retired = Promise.withResolvers<void>()
        const pending: RetiringCatalogWorker = {
          io: worker,
          resolve: retired.resolve,
          done: retired.promise,
          retryDelayMs: CATALOG_RETIRE_RETRY_INITIAL_MS,
        }
        this.retiringCatalog = pending
        this.changed()
        // Leave `this.catalog = CATALOG_HANDLE` charged and schedule automatic retirement retries
        // so queued catalog transactions unblock once transient `terminate()` errors clear.
        this.scheduleCatalogRetirementRetry(pending)
        throw new UnretiredCatalogWorkerError(hasRunError ? runError : stopError, retired.promise)
      }
      await this.returnCatalogHandle()
      throw hasRunError ? runError : stopError
    }
    await this.returnCatalogHandle()
    if (hasRunError) throw runError
    return result as T
  }

  async stageAsync(owner: OpfsOwner, source: OpfsSource): Promise<OpfsOffer> {
    try {
      return this.stage(owner, source)
    } catch (error) {
      if (!isQuotaExceededError(error) || !source.reclaimWorkerSlot) throw error
      if (!(await source.reclaimWorkerSlot())) throw error
      if (owner.stopped) throw new VfsErrnoError(Errno.ECANCELED, "OPFS owner stopped")
      return this.stage(owner, source)
    }
  }

  stage(owner: OpfsOwner, source: OpfsSource): OpfsOffer {
    const leaseId = ++this.nextLease
    const exited = () => {
      this.volumes.delete(volume)
      owner.exited(leaseId)
      this.changed()
    }
    const io = new PageOpfsWorker(source, exited, this.changed)
    const volume: Volume = { owner, io, cap: 0, pinned: false, accepted: false }
    owner.track(leaseId, volume)
    try {
      io.start(source.locks)
    } catch (error) {
      owner.reject(leaseId)
      throw error
    }
    return { ...io.mount, ownerRuntimeId: owner.id, leaseId }
  }

  grant(owner: OpfsOwner, volume: Volume, limit?: number, requested?: number): Promise<number> {
    this.locked = true
    return this.borrow(async () => {
      assertGrantable(owner, volume)
      const needed = requested ?? MIN_RUNTIME_OPFS_HANDLES
      const elastic = requested === undefined
      if (limit !== undefined && elastic) await this.makeRoom(needed, elastic, limit, owner)
      if (limit !== undefined && limit - owner.reservedHandles < needed) throw this.exhausted(owner)
      await this.makeRoom(needed, elastic)
      assertGrantable(owner, volume)
      const free = this.limit - this.reservedHandles
      if (free < needed) throw this.exhausted()
      const remaining = limit === undefined ? free : limit - owner.reservedHandles
      volume.cap = requested ?? Math.min(remaining, free)
      this.volumes.add(volume)
      return volume.cap
    })
  }

  /** Why a request found too few handles, of `owner`'s own when its limit is what refused. */
  private exhausted(owner?: OpfsOwner): Error {
    const returning =
      this.volumesOf(owner).some(({ io }) => io.exiting) || (!owner && this.catalogReturning)
    return returning ? new HandlesReturning(this.changes) : this.limitExceeded(owner)
  }

  /** Names the handles that only the end of the page frees, which no caller could find open. */
  private limitExceeded(owner?: OpfsOwner): VfsErrnoError {
    const unproven = this.unprovenHandles(owner)
    const reason = unproven
      ? `: ${unproven} of them stay reserved for an I/O Worker whose exit is unproven. Reload the page to free them`
      : ""
    return new VfsErrnoError(Errno.EMFILE, `Aggregate OPFS handle limit exceeded${reason}`)
  }

  private unprovenHandles(owner?: OpfsOwner): number {
    let count = !owner && this.retiringCatalog?.io.unproven ? this.catalog : 0
    for (const { io, cap } of this.volumesOf(owner)) if (io.unproven) count += cap
    return count
  }

  /** A catalog write has the permit and will return it: no failed stop of its Worker keeps it. */
  private get catalogReturning(): boolean {
    return this.catalog > 0 && !this.retiringCatalog
  }

  /** The volumes that hold handles: every one, or only `owner`'s. */
  private volumesOf(owner?: OpfsOwner): Volume[] {
    const volumes = Array.from(this.volumes)
    return owner ? volumes.filter((volume) => volume.owner === owner) : volumes
  }

  private async makeRoom(
    needed: number,
    elastic = false,
    limit = this.limit,
    owner?: OpfsOwner,
  ): Promise<void> {
    const available = () => limit - (owner ?? this).reservedHandles
    if (available() >= needed) return
    const volumes = this.volumesOf(owner)
    const candidates = volumes.filter(
      (v) => !v.pinned && !v.io.stopping && v.cap > MIN_RUNTIME_OPFS_HANDLES,
    )
    const reclaimable = candidates.reduce(
      (sum, volume) => sum + volume.cap - MIN_RUNTIME_OPFS_HANDLES,
      0,
    )
    if (available() + reclaimable < needed) throw this.exhausted(owner)
    candidates.sort((a, b) => b.cap - a.cap)
    const fair = Math.max(MIN_RUNTIME_OPFS_HANDLES, Math.floor(limit / (volumes.length + 1)))
    for (const volume of candidates) {
      const missing = needed - available()
      if (missing <= 0) return
      const target = elastic ? Math.min(fair, volume.cap - missing) : volume.cap - missing
      const cap = Math.max(MIN_RUNTIME_OPFS_HANDLES, target)
      const reply = await volume.io.trim(cap, this.trimTimeout)
      if (reply === OpfsMessage.TRIM_DEFERRED) continue
      if (reply && !volume.io.stopping) {
        volume.cap = cap
        this.changed()
      } else volume.pinned = true
    }
    if (available() < needed) throw this.exhausted(owner)
  }
}

/** One kernel or standalone caller. Neither loss nor disposal crosses this boundary. */
export class OpfsOwner {
  private readonly leases = new Map<number, Volume>()
  private readonly unavailableLeases = new Set<number>()
  private readonly failed = new Set<PageOpfsIo>()
  private failure = Promise.withResolvers<void>()
  private ended = false

  constructor(
    private readonly host: OpfsIoHost,
    readonly id: number,
    private readonly source: OpfsSource,
  ) {}

  get stopped(): boolean {
    return this.ended
  }

  get reservedHandles(): number {
    let count = 0
    for (const volume of this.leases.values()) count += volume.cap
    return count
  }

  async open(requested?: number): Promise<OpfsLease> {
    if (requested !== undefined) checkLimit(requested)
    return this.openWithPermits(requested)
  }

  /**
   * Open a metadata-only OPFS lease reserving 1 handle permit (`meta` SAH only, zero extents),
   * allowing idle workspace removal to coexist with a 1-handle catalog transaction at budget = 2.
   */
  openMetadataOnly(): Promise<OpfsLease> {
    return this.openWithPermits(META_ONLY_OPFS_HANDLES)
  }

  /** Run a transient catalog worker operation on this owner's `OpfsIoHost` and worker source. */
  withCatalogWorker<T>(run: (client: OpfsCatalogWorkerClient) => Promise<T>): Promise<T> {
    if (this.ended) return Promise.reject(new VfsErrnoError(Errno.ECANCELED, "OPFS owner stopped"))
    return this.host.withCatalogWorker(run, this.source, { owner: this })
  }

  /** Retry stopping any previously unretired catalog OPFS worker on this owner's host. */
  retirePendingCatalog(): Promise<void> {
    return this.host.retirePendingCatalog()
  }

  private async openWithPermits(requested: number | undefined): Promise<OpfsLease> {
    if (this.ended) throw new VfsErrnoError(Errno.ECANCELED, "OPFS owner stopped")
    const offer = await this.host.stageAsync(this, this.source)
    try {
      return { ...offer, maxHandles: await this.grant(offer.leaseId, requested) }
    } catch (error) {
      this.reject(offer.leaseId)
      throw error
    }
  }

  /** Stage ports for INIT. The kernel asks for handles only after taking the workspace lock. */
  prepare(mounts: readonly KernelWorkerMountConfig[]): readonly KernelWorkerMountConfig[] {
    const needsWorker = (mount: KernelWorkerMountConfig) =>
      mount.type === DriverKind.DISKFS && mount.backend === StorageBackend.OPFS && !mount.opfs
    if (!mounts.some(needsWorker)) return mounts
    return mounts.map((mount) =>
      needsWorker(mount) ? { ...mount, opfs: this.host.stage(this, this.source) } : mount,
    )
  }

  async grant(leaseId: number, requested?: number): Promise<number> {
    const volume = this.leases.get(leaseId)
    if (!volume) {
      if (this.unavailableLeases.delete(leaseId)) {
        throw new StorageUnavailableError("OPFS storage is unavailable")
      }
      throw new VfsErrnoError(Errno.EIO, "OPFS worker lost before open")
    }
    return this.host.grant(this, volume, this.source.limit, requested)
  }

  track(id: number, volume: Volume): void {
    this.leases.set(id, volume)
    void volume.io.retireFailed.then(() => {
      if (!this.leases.has(id)) return
      this.failed.add(volume.io)
      this.failure.resolve()
    })
  }

  exited(id: number): void {
    const volume = this.leases.get(id)
    if (volume) {
      if (volume.io.storageUnavailable) this.unavailableLeases.add(id)
      this.failed.delete(volume.io)
    }
    this.leases.delete(id)
  }

  accept(id: number): void {
    const volume = this.leases.get(id)
    if (volume) volume.accepted = true
  }

  reject(id: number): void {
    const volume = this.leases.get(id)
    if (!volume || volume.accepted) return
    const { io } = volume
    io.mount.opfsPort.close()
    io.mount.opfsControl.close()
    try {
      void io.stop(false)?.catch(() => {})
    } catch {
      this.failed.add(io)
      this.failure.resolve()
    }
  }

  private retryFailed(): void {
    this.failure = Promise.withResolvers<void>()
    const failures: unknown[] = []
    for (const io of this.failed) {
      try {
        void io.stop()?.catch(() => {})
        this.failed.delete(io)
      } catch (error) {
        failures.push(error)
      }
    }
    if (!failures.length) return
    this.failure.resolve()
    throw failures[0]
  }

  async join<T>(pending: Promise<T>): Promise<T> {
    const result = pending.then((value) => ({ value }))
    // A synchronous retry failure can end the join before the kernel rejects its shutdown.
    void result.catch(() => {})
    while (true) {
      const answer = await Promise.race([result, this.failure.promise])
      if (answer) return answer.value
      this.retryFailed()
    }
  }

  stop(notify = true): void | Promise<void> {
    this.ended = true
    this.host.changed()
    const exits: Promise<void>[] = []
    const failures: unknown[] = []
    for (const { io, accepted } of this.leases.values()) {
      if (!notify || !accepted) {
        io.mount.opfsPort.close()
        io.mount.opfsControl.close()
      }
      try {
        const exit = io.stop(notify)
        if (exit) exits.push(exit)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length) throw failures[0]
    if (exits.length) return Promise.all(exits).then(() => {})
  }
}

/** Each request may first wait out a stale slot handle for `handoffMs`, then gets `queueMs`. */
async function runOnCatalogWorker<T>(
  io: PageOpfsIo,
  queueMs: number,
  handoffMs: number,
  run: (client: OpfsCatalogWorkerClient) => Promise<T>,
): Promise<T> {
  let nextId = 1
  let failed: Error | undefined
  const pending = new Map<
    number,
    { resolve: (res: OpfsIoResponse) => void; reject: (err: Error) => void }
  >()
  const failPending = (error: Error): void => {
    if (failed) return
    failed = error
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }
  io.mount.opfsControl.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === OpfsMessage.UNAVAILABLE) {
      failPending(new StorageUnavailableError("OPFS catalog worker storage unavailable"))
      return
    }
    if (event.data === OpfsMessage.LOST) {
      failPending(new VfsErrnoError(Errno.EIO, "OPFS catalog worker failed"))
    }
  }
  io.mount.opfsPort.onmessage = (event: MessageEvent<OpfsIoResponse>) => {
    const entry = pending.get(event.data.id)
    if (!entry) return
    pending.delete(event.data.id)
    entry.resolve(event.data)
  }
  io.mount.opfsPort.onmessageerror = () => {
    failPending(new VfsErrnoError(Errno.EIO, "OPFS catalog worker sent an unreadable message"))
  }
  const send = async (req: OpfsIoRequest, transfer: Transferable[]): Promise<void> => {
    if (failed) throw failed
    const id = nextId++
    const response = await sendCatalogRequest(
      io.mount.opfsPort,
      pending,
      id,
      req,
      transfer,
      handoffMs + queueMs,
    )
    if (!response.ok) throw catalogIoError(response)
  }
  return run({
    writeSlot: (slot, bytes) => {
      const copy = new Uint8Array(bytes)
      return send(
        {
          id: 0,
          incarnation: 0,
          kind: OpfsIoKind.CATALOG_WRITE,
          slot,
          bytes: copy.buffer,
          handoffMs,
        },
        [copy.buffer],
      )
    },
    flushSlot: (slot, expectedBytes) => {
      const copy = new Uint8Array(expectedBytes)
      return send(
        {
          id: 0,
          incarnation: 0,
          kind: OpfsIoKind.CATALOG_FLUSH,
          slot,
          expectedBytes: copy.buffer,
          handoffMs,
        },
        [copy.buffer],
      )
    },
  })
}

function sendCatalogRequest(
  port: MessagePort,
  pending: Map<number, { resolve: (res: OpfsIoResponse) => void; reject: (err: Error) => void }>,
  id: number,
  req: OpfsIoRequest,
  transfer: Transferable[],
  timeoutMs: number,
): Promise<OpfsIoResponse> {
  return new Promise<OpfsIoResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new VfsErrnoError(Errno.EIO, "OPFS catalog worker operation timed out"))
    }, timeoutMs)
    pending.set(id, {
      resolve: (res) => {
        clearTimeout(timer)
        resolve(res)
      },
      reject: (err) => {
        clearTimeout(timer)
        reject(err)
      },
    })
    port.postMessage({ ...req, id }, transfer)
  })
}

async function createPageOpfsWorker(
  source: OpfsSource,
  onExit: () => void,
  assertAlive: () => void,
): Promise<PageOpfsWorker> {
  try {
    return new PageOpfsWorker(source, onExit)
  } catch (error) {
    if (!isQuotaExceededError(error) || !source.reclaimWorkerSlot) throw error
    if (!(await source.reclaimWorkerSlot())) throw error
    assertAlive()
    return new PageOpfsWorker(source, onExit)
  }
}

export const runtimeOpfsIoHost = new OpfsIoHost()

export function configureRuntimeOpfsHandleBudget(limit: number): void {
  runtimeOpfsIoHost.configure(limit)
}

/**
 * The error a catalog request's failure stands for. A catalog file that vanished while its open
 * waited, as Clear site data leaves it, is `OWNER_LOST`: the catalog's storage is gone, and no
 * retry brings back the rows it held.
 */
function catalogIoError(failure: OpfsIoFailure): Error {
  if (failure.code === OpfsIoErrorCode.STORAGE_LOST) return new VfsOwnerLostError(failure.message)
  return opfsIoError(failure)
}
