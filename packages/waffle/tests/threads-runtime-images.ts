import { WorkerLifetimeType } from "../core/worker-exit-lock.js"
import { THREAD_PRELOAD } from "../browser/worker/preload.js"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { swapGlobalWorker } from "./helpers/global-worker.js"

/** What an image Worker posts once its guest can no longer run. */
const GUEST_FINISHED: ReadonlySet<unknown> = new Set([
  WorkerMessageType.EXIT,
  WorkerMessageType.ERROR,
  WorkerMessageType.CLEANUP_ERROR,
  WorkerMessageType.THREAD_RETURNED,
])

/** The guest Worker bootstrap is the request, or the request with its operation ports. */
function bootstrapRequest(message: unknown): Partial<RuntimeWorkerRequest> | undefined {
  const request = Array.isArray(message) ? message[0] : message
  if (!request || typeof request !== "object") return undefined
  return request
}

/** One shared buffer a start message carried. Equal ids are the same buffer. */
interface PostedBuffer {
  /** Where the message had it, such as `filesystem.sab`. */
  readonly path: string
  readonly id: number
  readonly bytes: number
}

/** One thread start, without its buffers: holding them would look like a leak of the page's. */
interface ThreadLaunch {
  readonly worker: Worker
  readonly entry: NonNullable<RuntimeWorkerRequest["threadEntry"]>
  readonly buffers: readonly PostedBuffer[]
}

/** The shared buffers `value` reaches, as a message would carry them, by their path in it. */
function sharedBuffers(value: unknown, path = "", found = new Map<SharedArrayBuffer, string>()) {
  if (value instanceof SharedArrayBuffer) return found.has(value) ? found : found.set(value, path)
  if (ArrayBuffer.isView(value)) return sharedBuffers(value.buffer, path, found)
  if (typeof value !== "object" || value === null) return found
  for (const [key, part] of Object.entries(value))
    sharedBuffers(part, path ? `${path}.${key}` : key, found)
  return found
}

/**
 * Watches the Workers a page creates while a threaded program runs: which carry the process's
 * shared memory, which are thread images and with what tid, which thread images started and
 * returned, and which the runtime stopped. It reads only what crosses `postMessage`.
 */
export class ThreadImageWorkers {
  readonly created: Worker[] = []
  readonly preloads = new Map<Worker, unknown>()
  /** Bun reports a trusted close after destruction of the Worker realm. */
  readonly closed = new Set<Worker>()
  readonly stopped = new Set<Worker>()
  /** Every Worker that carries the process's shared memory: its main and thread images. */
  readonly images = new Set<Worker>()
  /** Image Workers whose guest reported its end instead of being stopped mid-run. */
  readonly finished = new Set<Worker>()
  readonly tids = new Map<Worker, number>()
  /** The process memory each image Worker received. Processes that run one after another can reuse one. */
  readonly memoryOf = new Map<Worker, WebAssembly.Memory>()
  /** Bootstrap post to lifetime reply on the page clock. Only browsers arm these locks. */
  readonly lifetimeReportMs: number[] = []
  readonly #postedAt = new Map<Worker, number>()
  readonly started = new Set<number>()
  readonly returned = new Set<number>()
  /** Thread ids whose Worker proved them over; the Worker may then run another thread. */
  readonly ended = new Set<number>()
  /** Every thread start the page posted, in order. One Worker can be in it more than once. */
  readonly launches: ThreadLaunch[] = []
  /** The bytes of shared buffers each thread Worker's guests allocated while they ran. */
  readonly allocated = new Map<Worker, number>()
  readonly #bufferIds = new WeakMap<SharedArrayBuffer, number>()
  #nextBuffer = 0
  /** Every native memory an image Worker received; a process maps exactly one. */
  readonly memories = new Set<WebAssembly.Memory>()
  /** Each image's park lane, which holds its job-stop acknowledgement. */
  readonly parkLanes = new Map<Worker, SharedArrayBuffer>()
  /** Each thread image's bootstrap claim word, by tid, as its filesystem lane carries it. */
  readonly claims = new Map<number, SharedArrayBuffer>()
  /** An unchanged claim word still names a bootstrap neither accepted nor retired. */
  readonly #unclaimed = new Map<SharedArrayBuffer, number>()

  get pendingBootstrap(): boolean {
    for (const [claim, initial] of this.#unclaimed)
      if (Atomics.load(new Int32Array(claim), 0) === initial) return true
    return false
  }

  /** Worker constructions to refuse once a process image's bootstrap was posted (a fault seam). */
  refusedConstructions = 0
  /** Thread image bootstrap posts to refuse (a fault seam). */
  refusedThreadPosts = 0
  /** Each new process memory, before the page posts the first image that maps it. */
  onMemory?: (memory: WebAssembly.Memory) => void
  /** Called when the page posts a thread image's bootstrap, before its guest runs. */
  onThreadBootstrap: ((tid: number) => void) | undefined

  /** A test can hold one page message at the boundary, then forward it unchanged. */
  intercept?: (message: unknown, send: () => void) => void

  /** Keep a Worker's message from the page until the returned promise settles. */
  hold?: (data: unknown, worker: Worker) => Promise<void> | undefined

  /** Let an image run on after the page stopped it, until the returned promise settles. */
  holdStop?: (image: Worker) => Promise<void>

  /** Interpose a message queue on a thread's attachment port. */
  interceptAttachments?: (port: MessagePort) => MessagePort

  /** Replace `globalThis.Worker` with an observed one; the result restores it. */
  install(): () => void {
    const NativeWorker = globalThis.Worker
    const interceptPost = this.intercept
    const created = (worker: Worker) => {
      this.created.push(worker)
      worker.addEventListener("close", (event) => {
        if (event.isTrusted) this.closed.add(worker)
      })
    }
    const refuse = () => {
      if (this.images.size === 0 || this.refusedConstructions === 0) return
      this.refusedConstructions--
      throw new Error("Worker construction refused")
    }
    // This listener is the first one, so a held message reaches no handler of the page.
    const received = (worker: Worker, event: MessageEvent) => {
      this.#received(worker, event.data)
      const held = this.hold?.(event.data, worker)
      if (!held) return
      event.stopImmediatePropagation()
      void held.finally(() => worker.onmessage!(event))
    }
    const refusePost = (message: unknown) => {
      if (bootstrapRequest(message)?.threadEntry === undefined || this.refusedThreadPosts === 0)
        return
      this.refusedThreadPosts--
      throw new Error("Worker post refused")
    }
    const posted = (worker: Worker, message: unknown) => this.#posted(worker, message)
    const intercept = (message: unknown, transfer: Transferable[]) => {
      if (!this.interceptAttachments) return transfer
      const request = bootstrapRequest(message)
      const owner = request?.processOwner
      if (!request?.threadEntry || !owner) return transfer
      const attachments = this.interceptAttachments(owner.attachments)
      request.processOwner = { ...owner, attachments }
      return transfer.map((port) => (port === owner.attachments ? attachments : port))
    }
    const afterPost = (worker: Worker) => {
      const tid = this.tids.get(worker)
      if (tid !== undefined) this.onThreadBootstrap?.(tid)
    }
    const stopped = (worker: Worker, stop: () => void) => {
      this.stopped.add(worker)
      if (!this.holdStop || !this.images.has(worker)) return stop()
      void this.holdStop(worker).finally(stop)
    }
    return swapGlobalWorker(
      class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          refuse()
          super(url, options)
          created(this)
          this.addEventListener("message", (event: MessageEvent) => received(this, event))
        }
        override postMessage(
          message: unknown,
          transfer?: Transferable[] | StructuredSerializeOptions,
        ): void {
          refusePost(message)
          posted(this, message)
          if (interceptPost) return interceptPost(message, () => this.#send(message, transfer))
          this.#send(message, transfer)
        }
        #send(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions): void {
          if (Array.isArray(transfer)) super.postMessage(message, intercept(message, transfer))
          else super.postMessage(message, transfer)
          afterPost(this)
        }
        override terminate(): void {
          stopped(this, () => super.terminate())
        }
      },
    )
  }

  /** The process's one shared memory, once an image Worker received it. */
  get memory(): WebAssembly.Memory {
    const [memory] = this.memories
    if (!memory || this.memories.size !== 1)
      throw new Error(`expected one process memory, saw ${this.memories.size}`)
    return memory
  }

  word(address: number): number {
    return Atomics.load(this.#words(), address / Int32Array.BYTES_PER_ELEMENT)
  }

  /** Store `value` at `address` and wake every waiter on it. */
  signal(address: number, value = 1): void {
    const words = this.#words()
    Atomics.store(words, address / Int32Array.BYTES_PER_ELEMENT, value)
    Atomics.notify(words, address / Int32Array.BYTES_PER_ELEMENT)
  }

  /** Wake one waiter on a 32-bit word; the count says whether one was parked there. */
  wake32(address: number): number {
    return Atomics.notify(this.#words(), address / Int32Array.BYTES_PER_ELEMENT, 1)
  }

  /** Wake one waiter on a 64-bit word. */
  wake64(address: number): number {
    const words = new BigInt64Array(this.memory.buffer)
    return Atomics.notify(words, address / BigInt64Array.BYTES_PER_ELEMENT, 1)
  }

  /** Whether the thread image with `tid` returned and ended, or its Worker was stopped. */
  retired(tid: number): boolean {
    if (!this.returned.has(tid)) return false
    if (this.ended.has(tid)) return true
    return Array.from(this.tids).some(
      ([worker, owned]) => owned === tid && this.stopped.has(worker),
    )
  }

  /** The most thread Workers that were alive at once. Only Bun reports a Worker's exit. */
  peakThreadImages = 0

  get threadImages(): number {
    return this.launches.length
  }

  #words(): Int32Array {
    return new Int32Array(this.memory.buffer)
  }

  #posted(worker: Worker, message: unknown): void {
    if (
      message &&
      typeof message === "object" &&
      "type" in message &&
      message.type === THREAD_PRELOAD
    )
      this.preloads.set(worker, message)
    const request = bootstrapRequest(message)
    if (!(request?.sharedMemory instanceof WebAssembly.Memory)) return
    if (!this.memories.has(request.sharedMemory)) this.onMemory?.(request.sharedMemory)
    this.memories.add(request.sharedMemory)
    this.images.add(worker)
    this.memoryOf.set(worker, request.sharedMemory)
    if (request.parkLane) this.parkLanes.set(worker, request.parkLane)
    const entry = request.threadEntry
    if (entry === undefined) return
    const { tid } = entry
    this.tids.set(worker, tid)
    this.launches.push({ worker, entry, buffers: this.#postedBuffers(request) })
    const alive = Array.from(this.tids.keys()).filter((image) => !this.closed.has(image))
    this.peakThreadImages = Math.max(this.peakThreadImages, alive.length)
    this.#postedAt.set(worker, performance.now())
    const claim = request.filesystem?.bootstrapClaim
    if (!claim) return
    this.claims.set(tid, claim)
    this.#unclaimed.set(claim, Atomics.load(new Int32Array(claim), 0))
  }

  #postedBuffers(request: Partial<RuntimeWorkerRequest>): PostedBuffer[] {
    return Array.from(sharedBuffers(request), ([buffer, path]) => {
      const id = this.#bufferIds.get(buffer) ?? this.#nextBuffer++
      this.#bufferIds.set(buffer, id)
      return { path, id, bytes: buffer.maxByteLength }
    })
  }

  #received(worker: Worker, data: unknown): void {
    if (!data || typeof data !== "object" || !("type" in data)) return
    if (this.images.has(worker) && GUEST_FINISHED.has(data.type)) this.finished.add(worker)
    const tid = this.tids.get(worker)
    if (tid === undefined) return
    const posted = this.#postedAt.get(worker)
    if (data.type === WorkerLifetimeType.REPORT && posted !== undefined) {
      this.lifetimeReportMs.push(performance.now() - posted)
      this.#postedAt.delete(worker)
    }
    if (data.type === WorkerMessageType.SHARED_CONTROL_ALLOCATION) {
      const { buffer } = data as unknown as { readonly buffer: SharedArrayBuffer }
      this.allocated.set(worker, (this.allocated.get(worker) ?? 0) + buffer.maxByteLength)
    }
    if (data.type === WorkerMessageType.THREAD_STARTED) this.started.add(tid)
    if (data.type === WorkerMessageType.THREAD_RETURNED) this.returned.add(tid)
    if (data.type === WorkerMessageType.THREAD_ENDED) this.ended.add(tid)
  }
}
