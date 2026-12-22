import type { BrowserGlobals } from "../globals.ts"
import type { ActorHost } from "../host.ts"
import { SimMessageEvent, type SimMessagePort } from "../ports.ts"
import type { Program } from "../program.ts"

type Handler<EventType> = ((event: EventType) => void) | null

/** What a site has at a Worker's URL. */
export interface WorkerCode {
  /** What its actors are called. */
  readonly id: string
  readonly program: Program
}

/** What a Worker's owner hears of an error the Worker did not catch: its text, and nothing else. */
class SimErrorEvent extends Event {
  constructor(readonly message: string) {
    super("error", { cancelable: true })
  }

  override get timeStamp(): number {
    return 0
  }
}

/** What a `Worker` object needs of the browser. */
interface WorkerThread {
  /** The owner sends the Worker `message`. */
  told(message: unknown): void
  /** The Worker's `message` reaches its owner. */
  said(message: unknown): void
  /** Ask the browser to stop the Worker's thread. It goes on until the browser does. */
  stop(): void
}

/**
 * The `Worker` object its owner holds. The Worker's own side is the other end of `port`, which
 * serves as its global scope.
 */
export class SimWorker extends EventTarget {
  onmessage: Handler<SimMessageEvent> = null
  /** Called for the errors that the suite expects. Any other fails the run. */
  onerror: Handler<Event> = null
  onmessageerror: Handler<Event> = null
  private terminated = false

  constructor(
    private readonly owner: ActorHost,
    private readonly port: SimMessagePort,
    private readonly thread: WorkerThread,
  ) {
    super()
    port.onmessage = ({ data, ports }) => {
      // Sent before the stop, and dropped by it.
      if (this.terminated) return
      thread.said(data)
      const event = new SimMessageEvent("message", { data, ports: ports as MessagePort[] })
      this.onmessage?.(event)
      this.dispatchEvent(event)
    }
  }

  postMessage(message: unknown, transfer?: readonly unknown[]): void {
    this.thread.told(message)
    this.port.postMessage(message, transfer)
  }

  /** Tell the owner of an error, behind the messages the Worker sent before. */
  failed(message: string): void {
    this.owner.post({
      kind: "worker-error",
      queue: this.port.name,
      detail: message,
      delay: this.owner.transit(),
      run: () => {
        if (this.terminated) return
        const event = new SimErrorEvent(message)
        this.onerror?.(event)
        this.dispatchEvent(event)
      },
    })
  }

  terminate(): void {
    this.owner.enter("Worker.terminate")
    if (this.terminated) return
    this.terminated = true
    this.port.close()
    this.thread.stop()
  }
}

/** The `Worker` constructor a page sees. */
export function workerConstructor(
  codeAt: (url: string, options: WorkerOptions | undefined) => WorkerCode,
  start: (code: WorkerCode) => SimWorker,
): unknown {
  return class Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
      return start(codeAt(String(url), options))
    }
  }
}

/** The global scope of a Worker, whose messages go through `scope`. */
export function workerScope(scope: SimMessagePort): BrowserGlobals {
  // Errors reach the owner. The Worker's own listeners for them hear nothing.
  const events = new EventTarget()
  return {
    scope,
    postMessage: scope.postMessage.bind(scope),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  }
}
