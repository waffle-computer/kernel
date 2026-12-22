import { AsyncLocalStorage } from "node:async_hooks"
import { attachOpfsIoWorkerPort, type OpfsIoWorkerEngine } from "../../vfs/diskfs/opfs-io-worker.js"
import { OpfsMessage } from "../../vfs/diskfs/opfs-messages.js"
import { countStorageCalls } from "../../vfs/diskfs/storage-calls.js"
import { SyncHandleOwner, syncHandleOwners } from "./fake-opfs.js"

const running = new AsyncLocalStorage<TestOpfsWorker>()

/** Every test Worker runs in this realm, so a call goes to the count of the Worker that made it. */
const countOfRunning = {
  get 0(): number {
    return running.getStore()?.count?.[0] ?? 0
  },
  set 0(value: number) {
    const count = running.getStore()?.count
    if (count) count[0] = value
  },
}

export class TestOpfsWorker extends EventTarget {
  private readonly exits = new Set<EventListener>()
  /** The sync handles this Worker's engine opened, which its exit releases. */
  private readonly handles = new SyncHandleOwner()
  port?: MessagePort
  trims?: MessagePort
  engine?: OpfsIoWorkerEngine
  /** The page's count of this Worker's settled storage calls. */
  count?: Int32Array
  readonly stopping = Promise.withResolvers<void>()
  terminated = false
  delayExit = false
  /** Lock checks each handle still fails after the exit, as Firefox frees them late. */
  releaseLag = 0

  override addEventListener(type: string, listener: EventListener): void {
    if (type === "close") this.exits.add(listener)
    else super.addEventListener(type, listener)
  }

  override removeEventListener(type: string, listener: EventListener): void {
    this.exits.delete(listener)
    super.removeEventListener(type, listener)
  }

  postMessage(message: {
    type: string
    port: MessagePort
    trims: MessagePort
    storageCalls?: SharedArrayBuffer
  }): void {
    if (message.type !== OpfsMessage.ATTACH) return
    if (message.storageCalls) this.count = new Int32Array(message.storageCalls)
    countStorageCalls(countOfRunning as unknown as Int32Array)
    this.port = message.port
    this.trims = message.trims
    const engine = attachOpfsIoWorkerPort(message.port, message.trims)
    const handle = engine.handle.bind(engine)
    engine.handle = (request) =>
      running.run(this, () => syncHandleOwners.run(this.handles, () => handle(request)))
    this.engine = engine
  }

  /** Whether this Worker still holds a sync handle it never closed. */
  get holdsHandles(): boolean {
    return this.handles.holding
  }

  /** The Worker stops: the browser releases every sync handle it held. */
  exit(): void {
    this.handles.release(this.releaseLag)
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
