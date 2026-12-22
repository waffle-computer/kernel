import type { ActorHost } from "../host.ts"
import { SimMessageEvent, type SimMessagePort } from "../ports.ts"

type Handler<EventType> = ((event: EventType) => void) | null

/**
 * The `Worker` object its owner holds. The Worker's own side is the other end of `port`, which
 * serves as its global scope.
 */
export class SimWorker extends EventTarget {
  onmessage: Handler<SimMessageEvent> = null
  /** Never called: an error a Worker does not catch fails the run. */
  onerror: Handler<Event> = null
  onmessageerror: Handler<Event> = null
  private terminated = false

  constructor(
    private readonly owner: ActorHost,
    private readonly port: SimMessagePort,
    /** Ask the browser to stop the Worker's thread. It goes on until the browser does. */
    private readonly stop: () => void,
  ) {
    super()
    port.onmessage = ({ data, ports }) => {
      // Sent before the stop, and dropped by it.
      if (this.terminated) return
      const event = new SimMessageEvent("message", { data, ports: ports as MessagePort[] })
      this.onmessage?.(event)
      this.dispatchEvent(event)
    }
  }

  postMessage(message: unknown, transfer?: readonly unknown[]): void {
    this.port.postMessage(message, transfer)
  }

  terminate(): void {
    this.owner.enter("Worker.terminate")
    if (this.terminated) return
    this.terminated = true
    this.port.close()
    this.stop()
  }
}
