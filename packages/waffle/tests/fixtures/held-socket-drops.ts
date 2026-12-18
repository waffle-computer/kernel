// Socket drop events held back on their way to the router, so a test picks the calls they meet.
import type { SocketDropListener, SocketKernelBridge } from "../../browser/net/socket-router.js"
import type { NetTestHarness } from "./n1-socket-harness.js"

/** Bounds a hang only; every wait below ends on an outcome long before it. */
const HANG_CAP_MS = 10_000

/**
 * A bridge whose socket drop events the test holds back, as a busy page or a slow kernel port
 * delays them, while the guest's next call arrives on its own lane port. It can also lose the
 * held events and report the kernel stopped, as when the kernel Worker dies after posting them.
 */
export class HeldDrops {
  private held = true
  private lost = false
  private readonly queue: (() => void)[] = []
  private readonly kernelStopped = new Set<() => void>()

  wrap(base: SocketKernelBridge): SocketKernelBridge {
    return {
      ...base,
      onSocketLastFdClosed: (listener) => base.onSocketLastFdClosed(this.deliver(listener)),
      onSocketLastRefDrop: (listener) => base.onSocketLastRefDrop(this.deliver(listener)),
      onKernelStopped: (listener) => {
        this.kernelStopped.add(listener)
        const unsubscribe = base.onKernelStopped(listener)
        return () => {
          this.kernelStopped.delete(listener)
          return unsubscribe()
        }
      },
    }
  }

  release(): void {
    this.held = false
    for (const deliver of this.queue.splice(0)) deliver()
  }

  /** The held events never arrive. */
  lose(): void {
    this.lost = true
    this.queue.length = 0
  }

  /** Run the stop listeners, as the page does once the kernel Worker's exit is proven. */
  stopKernel(): void {
    for (const listener of Array.from(this.kernelStopped)) listener()
  }

  private deliver(listener: SocketDropListener): SocketDropListener {
    return (endpointId, sequence) => {
      if (this.lost) return
      if (!this.held) {
        listener(endpointId, sequence)
        return
      }
      this.queue.push(() => listener(endpointId, sequence))
    }
  }
}

/** Resolves once `call` settled or the router holds it behind a published drop. */
export async function settledOrFenced<T>(h: NetTestHarness, call: Promise<T>): Promise<void> {
  let settled = false
  const markSettled = () => {
    settled = true
  }
  // Only marks settlement: the caller awaits `call` itself, so its outcome surfaces there.
  void call.then(markSettled, markSettled)
  const deadline = Date.now() + HANG_CAP_MS
  while (!settled && h.router.fencedCallCount === 0) {
    if (Date.now() > deadline) throw new Error("the call neither settled nor waited on a drop")
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}
