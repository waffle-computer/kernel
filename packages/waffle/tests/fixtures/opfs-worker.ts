import { AsyncLocalStorage } from "node:async_hooks"
import {
  type FakeOpfsHooks,
  type HandleUnlock,
  OpfsClient,
} from "../../../../tools/waffle-sim/origin/opfs-handles.ts"
import { FakeOpfsDirectory, receivedHandle } from "../../../../tools/waffle-sim/origin/opfs.ts"
import {
  attachOpfsIoWorkerPort,
  type OpfsIoRequest,
  type OpfsIoWorkerEngine,
} from "../../vfs/diskfs/opfs-io-worker.js"
import { OpfsMessage } from "../../vfs/diskfs/opfs-messages.js"
import { countStorageCalls } from "../../vfs/diskfs/storage-calls.js"

/** The Worker whose code runs now: every test Worker shares this realm and its root handle. */
export const runningClient = new AsyncLocalStorage<OpfsClient>()

/** A fake OPFS root whose sync handles belong to the test Worker that opens them. */
export function sharedOpfsRoot(hooks: FakeOpfsHooks = {}): FakeOpfsDirectory {
  return new FakeOpfsDirectory({ ...hooks, client: () => runningClient.getStore() })
}

/** `request` as a browser delivers it: its root is a handle, not the plain data this realm clones. */
function received(request: OpfsIoRequest): OpfsIoRequest {
  if (!("lockRoot" in request) || !request.lockRoot) return request
  const lockRoot = receivedHandle(request.lockRoot) as unknown as FileSystemDirectoryHandle
  return { ...request, lockRoot }
}

/** Serve `port` with an I/O Worker engine of this realm. */
export function attachTestOpfsPort(port: MessagePort, trims?: MessagePort): OpfsIoWorkerEngine {
  const engine = attachOpfsIoWorkerPort(port, trims)
  const handle = engine.handle.bind(engine)
  engine.handle = (request) => handle(received(request))
  return engine
}

/** The page's count of the storage calls each test Worker settled. */
const counts = new WeakMap<OpfsClient, Int32Array>()

const runningCount = (): Int32Array | undefined => {
  const client = runningClient.getStore()
  return client && counts.get(client)
}

/** Every test Worker runs in this realm, so a call goes to the count of the Worker that made it. */
const countOfRunning = {
  get 0(): number {
    return runningCount()?.[0] ?? 0
  },
  set 0(value: number) {
    const count = runningCount()
    if (count) count[0] = value
  },
}

export class TestOpfsWorker extends EventTarget {
  private readonly exits = new Set<EventListener>()
  /** The sync handles this Worker's engine opened, which its exit releases. */
  private readonly handles = new OpfsClient("opfs-io")
  port?: MessagePort
  trims?: MessagePort
  engine?: OpfsIoWorkerEngine
  readonly stopping = Promise.withResolvers<void>()
  terminated = false
  delayExit = false
  /** The exit leaves every file held until `freeFile`, as Firefox frees them late. */
  freesLate = false
  /** Files this Worker held when it exited and the browser has not freed yet. */
  private unlocks: HandleUnlock[] = []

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
    if (message.storageCalls) counts.set(this.handles, new Int32Array(message.storageCalls))
    countStorageCalls(countOfRunning as unknown as Int32Array)
    this.port = message.port
    this.trims = message.trims
    const engine = attachTestOpfsPort(message.port, message.trims)
    const handle = engine.handle.bind(engine)
    engine.handle = (request) => runningClient.run(this.handles, () => handle(request))
    this.engine = engine
  }

  /** The page's count of this Worker's settled storage calls. */
  get count(): Int32Array | undefined {
    return counts.get(this.handles)
  }

  /** Whether this Worker still holds a sync handle it never closed. */
  get holdsHandles(): boolean {
    return this.handles.holding
  }

  /** The browser frees the file at `path`, if this Worker held it when it exited. */
  freeFile(path: string): void {
    for (const unlock of this.unlocks) if (unlock.path === path) unlock.free()
    this.unlocks = this.unlocks.filter((unlock) => unlock.path !== path)
  }

  /** The Worker stops: the browser frees every file it held, at once unless `freesLate`. */
  exit(): void {
    const unlocks = this.handles.stop()
    if (this.freesLate) this.unlocks.push(...unlocks)
    else for (const unlock of unlocks) unlock.free()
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
