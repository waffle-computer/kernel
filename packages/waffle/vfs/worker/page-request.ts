import { Errno, VfsErrnoError } from "../errno.js"
import { vfsErrorFromWire } from "../runtime-error.js"
import {
  OpfsLeaseEvent,
  type KernelEventSink,
  type KernelWorkerNotification,
  type KernelWorkerMountConfig,
  type PageAnswer,
  type OpfsLease,
  type OpfsOffer,
} from "./protocol.js"

function decodePageAnswerError(error: Extract<PageAnswer, { readonly ok: false }>["error"]): Error {
  const { message, vfsError, errno } = error
  if (vfsError) return vfsErrorFromWire(vfsError, message)
  return new VfsErrnoError(errno ?? Errno.EIO, message)
}

/**
 * Replies use the long-lived kernel channel. Firefox can drop shared memory posted on a
 * one-shot port its sender closes in the same task.
 */
export class PageRequests {
  private readonly staged = new Set<OpfsOffer>()
  private next = 0
  private stopped = false
  private readonly waiting = new Map<number, (answer: PageAnswer) => void>()

  constructor(private readonly emit: () => KernelEventSink | undefined) {}

  /** For a FIFO pipe or a cell, where a page that fails and one that refuses mean the same. */
  ask<T>(message: (request: number) => KernelWorkerNotification): Promise<T | undefined> {
    return this.request<T>(message).catch(() => undefined)
  }

  /**
   * Like `ask`, but rejects with the decoded page error (`VfsErrnoError` / `VfsError`), or with
   * `EIO` when there is no page to ask or it stopped first. `undefined` is then the page's answer.
   */
  async askOrThrow<T>(
    message: (request: number) => KernelWorkerNotification,
  ): Promise<T | undefined> {
    const value = await this.request<T>(message)
    if (value === undefined && (this.stopped || !this.emit()))
      throw new VfsErrnoError(Errno.EIO, "The page stopped before it answered")
    return value
  }

  /**
   * Issue a cancellable page request whose abort sends `cancelMessage(request)` to the page and
   * rejects immediately with `cancelError()`, without affecting sibling requests.
   */
  requestWithAbort<T>(
    message: (request: number) => KernelWorkerNotification,
    cancelMessage: (request: number) => KernelWorkerNotification,
    signal: AbortSignal | undefined,
    cancelError: () => Error,
  ): Promise<T> {
    const emit = this.emit()
    if (!emit || this.stopped || signal?.aborted) return Promise.reject(cancelError())
    const request = ++this.next
    const result = Promise.withResolvers<T>()
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      this.waiting.delete(request)
      signal?.removeEventListener("abort", onAbort)
      try {
        this.emit()?.(cancelMessage(request))
      } catch {
        // Best-effort cancel notice when the host channel is already tearing down.
      }
      result.reject(cancelError())
    }
    this.waiting.set(request, (answer) => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", onAbort)
      if (answer.ok) return result.resolve(answer.value as T)
      result.reject(decodePageAnswerError(answer.error))
    })
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      emit(message(request))
    } catch (error) {
      if (!settled) {
        settled = true
        this.waiting.delete(request)
        signal?.removeEventListener("abort", onAbort)
        result.reject(error)
      }
    }
    return result.promise
  }

  private request<T>(
    message: (request: number) => KernelWorkerNotification,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const emit = this.emit()
    if (!emit || this.stopped || signal?.aborted) return Promise.resolve(undefined)
    const request = ++this.next
    const result = Promise.withResolvers<T | undefined>()
    const cancel = () => this.answered(request, { ok: true, value: undefined })
    this.waiting.set(request, (answer) => {
      signal?.removeEventListener("abort", cancel)
      if (answer.ok) return result.resolve(answer.value as T)
      result.reject(decodePageAnswerError(answer.error))
    })
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      emit(message(request))
    } catch (error) {
      this.waiting.delete(request)
      signal?.removeEventListener("abort", cancel)
      result.reject(error)
    }
    return result.promise
  }

  answered(request: number, answer: PageAnswer): void {
    const receive = this.waiting.get(request)
    if (!receive) {
      if (answer.ok && answer.transfer) this.discard(answer.value)
      return
    }
    this.waiting.delete(request)
    receive(answer)
  }

  /** INIT owns all transferred endpoints, even those whose mount is never reached. */
  stage(mounts: readonly KernelWorkerMountConfig[]): void {
    for (const mount of mounts) if (mount.opfs) this.staged.add(mount.opfs)
  }

  discardStaged(): void {
    for (const offer of this.staged) this.discard(offer)
  }

  async volume(offer: OpfsOffer | undefined, signal: AbortSignal): Promise<OpfsLease> {
    if (!offer) {
      const lease = await this.request<OpfsLease>(
        (request) => ({ type: OpfsLeaseEvent.REQUEST, request }),
        signal,
      )
      if (lease) return lease
      throw new VfsErrnoError(Errno.ECANCELED, "OPFS lease cancelled")
    }
    this.staged.delete(offer)
    try {
      const maxHandles = await this.request<number>(
        (request) => ({ type: OpfsLeaseEvent.GRANT, request, leaseId: offer.leaseId }),
        signal,
      )
      if (!maxHandles) throw new VfsErrnoError(Errno.ECANCELED, "OPFS grant cancelled")
      return { ...offer, maxHandles }
    } catch (error) {
      this.discard(offer)
      throw error
    }
  }

  async completeCatalogPublication(workspace: string, signal: AbortSignal): Promise<void> {
    const completed = await this.request<boolean>(
      (request) => ({ type: OpfsLeaseEvent.COMPLETE_PUBLICATION, request, workspace }),
      signal,
    )
    if (completed === undefined) {
      throw new VfsErrnoError(Errno.ECANCELED, "Catalog publication recovery cancelled")
    }
    if (!completed) {
      throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} is no longer active`)
    }
  }

  discard(lease: OpfsOffer): void {
    this.staged.delete(lease)
    lease.opfsPort.close()
    lease.opfsControl.close()
    this.emit()?.({ type: OpfsLeaseEvent.REJECT, leaseId: lease.leaseId })
  }

  stop(): void {
    this.stopped = true
    for (const request of this.waiting.keys())
      this.answered(request, { ok: true, value: undefined })
  }
}
