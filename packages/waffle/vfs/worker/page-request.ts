import { StorageBackend } from "../types.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { VfsError } from "../runtime-error.js"
import {
  OpfsLeaseEvent,
  type KernelEventSink,
  type KernelWorkerNotification,
  type PageAnswer,
  type OpfsLease,
  type OpfsOffer,
} from "./protocol.js"

/**
 * Replies use the long-lived kernel channel. Firefox can drop shared memory posted on a
 * one-shot port its sender closes in the same task.
 */
export class PageRequests {
  private next = 0
  private stopped = false
  private readonly waiting = new Map<number, (answer: PageAnswer) => void>()

  constructor(private readonly emit: () => KernelEventSink | undefined) {}

  ask<T>(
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
      const { message, code, errno } = answer.error
      if (code) return result.reject(new VfsError(code, StorageBackend.OPFS, message))
      result.reject(new VfsErrnoError(errno ?? Errno.EIO, message))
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

  async volume(offer: OpfsOffer | undefined, signal: AbortSignal): Promise<OpfsLease> {
    if (!offer) {
      const lease = await this.ask<OpfsLease>(
        (request) => ({ type: OpfsLeaseEvent.REQUEST, request }),
        signal,
      )
      if (lease) return lease
      throw new VfsErrnoError(Errno.ECANCELED, "OPFS lease cancelled")
    }
    try {
      const maxHandles = await this.ask<number>(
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

  discard(lease: OpfsOffer): void {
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
