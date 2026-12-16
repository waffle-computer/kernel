import {
  attachOpfsIoWorkerPort,
  type OpfsHandoffWindows,
  type OpfsIoWorkerEngine,
} from "../../vfs/diskfs/opfs-io-worker.js"
import { OpfsMessage } from "../../vfs/diskfs/opfs-messages.js"

export class TestOpfsWorker extends EventTarget {
  private readonly exits = new Set<EventListener>()
  port?: MessagePort
  trims?: MessagePort
  engine?: OpfsIoWorkerEngine
  readonly stopping = Promise.withResolvers<void>()
  terminated = false
  delayExit = false

  constructor(private readonly handoff?: OpfsHandoffWindows) {
    super()
  }

  override addEventListener(type: string, listener: EventListener): void {
    if (type === "close") this.exits.add(listener)
    else super.addEventListener(type, listener)
  }

  override removeEventListener(type: string, listener: EventListener): void {
    this.exits.delete(listener)
    super.removeEventListener(type, listener)
  }

  postMessage(message: { type: string; port: MessagePort; trims: MessagePort }): void {
    if (message.type !== OpfsMessage.ATTACH) return
    this.port = message.port
    this.trims = message.trims
    this.engine = attachOpfsIoWorkerPort(message.port, message.trims, this.handoff)
  }

  exit(): void {
    this.port?.close()
    this.trims?.close()
    for (const listener of this.exits) listener({ isTrusted: true } as Event)
  }

  terminate(): void {
    this.terminated = true
    this.stopping.resolve()
    if (!this.delayExit) this.exit()
  }

  asWorker(): Worker {
    return this as unknown as Worker
  }
}

export function testOpfsWorker(): Worker {
  return new TestOpfsWorker().asWorker()
}
