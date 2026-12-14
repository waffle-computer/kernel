import { CopyWord, ProducerState } from "../../core/control/park-lane.js"
import type { SharedGuestBacking, SharedGuestMapper } from "../../memory/shared-guest.js"
import type { ContextKey } from "../types.js"
import type { ProducerMemoryAttachment } from "../shared/mappings.js"

interface RegisteredProducer {
  readonly memory: WebAssembly.Memory
  readonly backing: SharedGuestBacking
  readonly copy?: Int32Array
  activeMapper: SharedGuestMapper | undefined
  activeAttachSeq: number
}

/**
 * Page-side coordinator between `ProcessBroker`'s `SharedGuestBacking` and `waffle-fs`'s lazy
 * `MAP_SHARED` producer-memory attachments. Tracks `waffle-fs` as an explicit `SharedGuestMapper`
 * so `SharedGuestBacking` only retires once VFS acknowledges dropping its `WebAssembly.Memory` /
 * `SharedArrayBuffer` reference (or kernel exit is proven); unproven kernel loss keeps it charged.
 */
export class ProducerMemoryRegistry {
  private readonly registered = new Map<ContextKey, RegisteredProducer>()
  private nextAttachSeq = 1
  private detachRpc: ((contextKey: ContextKey) => Promise<void>) | undefined
  private isKernelStopped: (() => boolean) | undefined

  bindHost(detachRpc: (contextKey: ContextKey) => Promise<void>, isKernelStopped: () => boolean) {
    this.detachRpc = detachRpc
    this.isKernelStopped = isKernelStopped
    return this.handler()
  }

  async detach(contextKey: ContextKey): Promise<void> {
    if (!this.registered.has(contextKey)) return
    if (this.isKernelStopped?.()) {
      this.completeDetach(contextKey)
      return
    }
    try {
      await this.detachRpc?.(contextKey)
      this.completeDetach(contextKey)
    } catch (error) {
      if (this.isKernelStopped?.()) {
        this.completeDetach(contextKey)
        return
      }
      this.failDetach(contextKey, error)
      throw error
    }
  }

  register(
    contextKey: ContextKey,
    memory: WebAssembly.Memory,
    backing: SharedGuestBacking,
    copyControl?: SharedArrayBuffer,
  ): void {
    this.registered.set(contextKey, {
      memory,
      backing,
      copy: copyControl ? new Int32Array(copyControl) : undefined,
      activeMapper: undefined,
      activeAttachSeq: 0,
    })
  }

  has(contextKey: ContextKey): boolean {
    return this.registered.has(contextKey)
  }

  handler() {
    return {
      request: (contextKey: ContextKey) => this.handleRequest(contextKey),
      detached: (contextKey: ContextKey, attachSeq: number) =>
        this.handleDetached(contextKey, attachSeq),
    }
  }

  /** Answer a lazy `producer-memory-request` from `waffle-fs`, minting a tracked `SharedGuestMapper`. */
  handleRequest(contextKey: ContextKey): ProducerMemoryAttachment | undefined {
    const entry = this.registered.get(contextKey)
    if (!entry) return undefined
    if (entry.activeMapper) {
      return { memory: entry.memory, attachSeq: entry.activeAttachSeq }
    }
    // Acquire before transfer, including the interval before the first extent is
    // installed. A stale detach must never reopen a later attachment's admission.
    const { copy } = entry
    if (
      copy &&
      Atomics.compareExchange(copy, CopyWord.PRODUCER, ProducerState.FREE, ProducerState.MAPPED) !==
        ProducerState.FREE
    )
      return undefined
    let mapper: SharedGuestMapper
    try {
      mapper = entry.backing.mapper("waffle-fs")
      mapper.transfer()
    } catch {
      if (copy) Atomics.store(copy, CopyWord.PRODUCER, ProducerState.FREE)
      return undefined
    }
    const attachSeq = this.nextAttachSeq++
    entry.activeMapper = mapper
    entry.activeAttachSeq = attachSeq
    return { memory: entry.memory, attachSeq }
  }

  /** Acknowledge that `waffle-fs` dropped all references for `(contextKey, attachSeq)`. */
  handleDetached(contextKey: ContextKey, attachSeq: number): void {
    const entry = this.registered.get(contextKey)
    if (!entry || !entry.activeMapper || entry.activeAttachSeq !== attachSeq) return
    const mapper = entry.activeMapper
    entry.activeMapper = undefined
    entry.activeAttachSeq = 0
    mapper.detached()
    if (entry.copy) Atomics.store(entry.copy, CopyWord.PRODUCER, ProducerState.FREE)
  }

  /**
   * Complete an explicit `detachProducerMemory(contextKey)` RPC after physical Worker stop:
   * detaches any active `waffle-fs` mapper and forgets the producer registration.
   */
  completeDetach(contextKey: ContextKey): void {
    const entry = this.registered.get(contextKey)
    if (!entry) return
    this.registered.delete(contextKey)
    if (!entry.activeMapper) return
    const mapper = entry.activeMapper
    entry.activeMapper = undefined
    entry.activeAttachSeq = 0
    mapper.detached()
    if (entry.copy) Atomics.store(entry.copy, CopyWord.PRODUCER, ProducerState.FREE)
  }

  /** Record a failed/unproven detach so the backing stays charged as `Debt`. */
  failDetach(contextKey: ContextKey, cause: unknown): void {
    const entry = this.registered.get(contextKey)
    if (!entry) return
    this.registered.delete(contextKey)
    if (!entry.activeMapper) return
    const mapper = entry.activeMapper
    entry.activeMapper = undefined
    entry.activeAttachSeq = 0
    mapper.failed(cause)
  }

  /** Kernel stopped: proven exit releases every attached `waffle-fs` mapper; unproven fails them. */
  kernelEnded(proven: boolean, cause?: unknown): void {
    const entries = Array.from(this.registered.values())
    this.registered.clear()
    const error = cause ?? new Error("VFS kernel Worker exit is unproven")
    for (const entry of entries) {
      const mapper = entry.activeMapper
      if (!mapper) continue
      entry.activeMapper = undefined
      entry.activeAttachSeq = 0
      if (proven) mapper.detached()
      else mapper.failed(error)
    }
  }
}
