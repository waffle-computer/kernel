/** Whether a disk's requests may leave for its I/O Worker. */
export const StorageGateState = Object.freeze({
  /** Requests leave at once. */
  OPEN: "open",
  /** Requests wait for the gate to open or fail. */
  CLOSED: "closed",
  /** Every waiting and later request rejects with the gate's failure. */
  FAILED: "failed",
} as const)
export type StorageGateState = (typeof StorageGateState)[keyof typeof StorageGateState]

/**
 * The gate a parked volume closes in front of its disk. Requests already sent drain; later ones
 * wait at the gate and leave once it opens, or reject once it fails. A blocked request is a wait
 * with three exits: the volume reattaches, is superseded, or shuts down.
 */
export class StorageGate {
  private current: StorageGateState = StorageGateState.OPEN
  private failure: Error | undefined
  /** Settles when the gate opens or fails, so waiters look again. */
  private changed = Promise.withResolvers<void>()
  private inFlight = 0
  private drained: ReturnType<typeof Promise.withResolvers<void>> | undefined

  get state(): StorageGateState {
    return this.current
  }

  /** Check without entering the gate. After a wait the caller must check again, even on failure. */
  waitIfClosed(): Promise<void> | undefined {
    if (this.failure) throw this.failure
    if (this.current === StorageGateState.CLOSED) return this.changed.promise
  }

  /** Run `send` once the gate lets it leave. It counts as in flight until it settles. */
  async pass<T>(send: () => Promise<T>): Promise<T> {
    while (this.current !== StorageGateState.OPEN) {
      if (this.failure) throw this.failure
      await this.changed.promise
    }
    this.inFlight += 1
    try {
      return await send()
    } finally {
      this.inFlight -= 1
      if (this.inFlight === 0) this.drained?.resolve()
    }
  }

  /** Hold later requests at the gate. Resolves once every request already sent has settled. */
  close(): Promise<void> {
    if (this.current === StorageGateState.OPEN) {
      this.current = StorageGateState.CLOSED
      this.changed = Promise.withResolvers<void>()
    }
    if (this.inFlight === 0) return Promise.resolve()
    this.drained ??= Promise.withResolvers<void>()
    return this.drained.promise
  }

  /** Let waiting and later requests leave. A failed gate stays failed. */
  open(): void {
    if (this.current !== StorageGateState.CLOSED) return
    this.current = StorageGateState.OPEN
    this.drained = undefined
    this.changed.resolve()
  }

  /** Reject every waiting and later request with `error`. The first failure stands. */
  fail(error: Error): void {
    if (this.current === StorageGateState.FAILED) return
    this.current = StorageGateState.FAILED
    this.failure = error
    this.changed.resolve()
  }
}
