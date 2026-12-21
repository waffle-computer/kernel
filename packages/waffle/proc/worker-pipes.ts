import { OpenDescription } from "../core/descriptors.js"
import { requireBootstrapClaim, type BootstrapClaimed } from "../core/control/bootstrap-claim.ts"
import {
  Int32ArrayConstructor,
  atomicsLoad,
  isInstance,
  isSharedArrayBuffer,
  sharedArrayBufferByteLength,
  typedArrayBuffer,
  typedArrayByteOffset,
} from "./intrinsics.ts"
import { PipeDirection } from "../core/slot-kind.js"
import { allocatePipeBuffer, waitChangedMacrotask } from "./pipe/control.js"
import {
  PipeController,
  PipeEndpoint,
  PipePublicationRegistry,
  attachPipeController,
  attachPipeEndpoint,
  attachPipePublicationRegistry,
  type PipeEndpointHandle,
  type PipeOptions,
  type PipePublicationRegistryHandle,
  type PipeReservation,
  type PipeSharedHandle,
} from "./pipes.js"
import { OwnPipeBuffers } from "./pipe/own-buffers.js"
import { returnPipeBuffer, servesUse } from "./pipe/reuse.js"
import { pipeSharedHandle } from "./pipe/shared-pipe.js"
import { TtyEndpoint, type TtyEndpointTransport } from "./tty/endpoint.js"
import { TtyRole } from "./tty/table.js"
import {
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessTransport,
} from "./worker-client.js"
import { NodeKinds } from "../core/node-kinds.js"
import { ResourceKind } from "./owner/resource-kind.js"

export interface WorkerPipeDescriptorToken {
  kind: typeof ResourceKind.PIPE
  endpoint: PipeEndpointHandle
}
export interface WorkerTtyDescriptorToken extends BootstrapClaimed {
  kind: typeof ResourceKind.TTY
  slot: number
  generation: number
  endpointId: number
  role: TtyRole
  viaCtty?: boolean
  fdflags: SharedArrayBuffer
  transferId?: number
}
export function isWorkerPipeDescriptorToken(token: unknown): token is WorkerPipeDescriptorToken {
  return (
    typeof token === "object" && token !== null && "kind" in token && token.kind === NodeKinds.PIPE
  )
}
export function isWorkerTtyDescriptorToken(token: unknown): token is WorkerTtyDescriptorToken {
  return (
    typeof token === "object" &&
    token !== null &&
    "kind" in token &&
    token.kind === ResourceKind.TTY
  )
}
export interface WorkerPipeCodecOptions extends Pick<
  PipeOptions,
  "allocateShared" | "checkActive" | "interrupted" | "sharedDirectoryWake"
> {
  /** Filesystem and terminal resources remain owned by their own transfer adapters. */
  fallback?: WorkerDescriptorCodec
  /** Controller imports register the shared pipe with the page for retirement. */
  onPipe?(handle: PipeEndpointHandle): void
  /** Guest-side TTY transport used to wrap inherited TTY tokens into local `TtyEndpoint` proxies. */
  ttyTransport?: TtyEndpointTransport | (() => TtyEndpointTransport)
  /** Page-side rollback hook releasing an unadopted TTY transfer hold on discard. */
  onReleaseTtyTransfer?(transferId: number): void
  /** Directory wake word notified on job stop; imported pipes match this per endpoint. */
  directoryWake?: Int32Array
}

function sameWakeWord(left: Int32Array | undefined, right: Int32Array | undefined): boolean {
  if (
    !left ||
    !right ||
    !isInstance(left, Int32ArrayConstructor) ||
    !isInstance(right, Int32ArrayConstructor)
  )
    return false
  return (
    typedArrayBuffer(left) === typedArrayBuffer(right) &&
    typedArrayByteOffset(left) === typedArrayByteOffset(right)
  )
}

/** An endpoint token transfers its retained lifetime, rather than cloning a new reference on
 * import. The page's proxy and the guest therefore close the same lifetime idempotently.
 */
export function createWorkerPipeCodec(options: WorkerPipeCodecOptions = {}): WorkerDescriptorCodec {
  return {
    export(descriptor, pid): unknown {
      if (isInstance(descriptor.resource, TtyEndpoint)) {
        const tty = descriptor.resource
        return {
          kind: ResourceKind.TTY,
          slot: tty.slot,
          generation: tty.generation,
          endpointId: tty.endpointId,
          role: tty.role,
          ...(tty.viaCtty ? { viaCtty: true } : {}),
          fdflags: tty.fdflagsBuffer,
        } satisfies WorkerTtyDescriptorToken
      }
      if (!isInstance(descriptor.resource, PipeEndpoint)) {
        if (options.fallback) return options.fallback.export(descriptor, pid)
        throw new TypeError(`unsupported worker descriptor: ${descriptor.resource.kind}`)
      }
      const endpoint = descriptor.resource.forProcess(pid)
      return {
        kind: NodeKinds.PIPE,
        endpoint: endpoint.handle(),
      } satisfies WorkerPipeDescriptorToken
    },
    import(token, pid): OpenDescription {
      if (isWorkerTtyDescriptorToken(token)) {
        requireBootstrapClaim(token)
        if (
          (token.role !== TtyRole.MASTER && token.role !== TtyRole.SLAVE) ||
          !isSharedArrayBuffer(token.fdflags) ||
          sharedArrayBufferByteLength(token.fdflags) !== 4
        ) {
          throw new TypeError("invalid tty descriptor token")
        }
        if (!options.ttyTransport) {
          let closed = false
          const release = () => {
            if (closed) return
            closed = true
            if (token.transferId !== undefined) options.onReleaseTtyTransfer?.(token.transferId)
          }
          return new OpenDescription(
            {
              kind: NodeKinds.TERMINAL,
              read: () => 0,
              write: () => 0,
              readiness: () => ({ readable: false, writable: false, hangup: false }),
              close: release,
            },
            release,
          )
        }
        const transport =
          typeof options.ttyTransport === "function" ? options.ttyTransport() : options.ttyTransport
        const endpoint = new TtyEndpoint(
          token.slot,
          token.generation,
          token.endpointId,
          token.role,
          transport,
          token.fdflags,
          0,
          token.viaCtty === true,
        )
        return new OpenDescription(endpoint, () => endpoint.close())
      }
      if (!isWorkerPipeDescriptorToken(token)) {
        if (options.fallback) return options.fallback.import(token, pid)
        throw new TypeError("unsupported worker descriptor token")
      }
      if (token.endpoint.pid !== pid)
        throw new TypeError("pipe descriptor belongs to another process")
      requireBootstrapClaim(token.endpoint)
      options.onPipe?.(token.endpoint)
      const sharedDirectoryWake =
        options.directoryWake !== undefined
          ? sameWakeWord(token.endpoint.wake, options.directoryWake)
          : options.sharedDirectoryWake === true
      const endpoint = attachPipeEndpoint(token.endpoint, {
        allocateShared: options.allocateShared,
        checkActive: options.checkActive,
        interrupted: options.interrupted,
        sharedDirectoryWake,
      })
      return new OpenDescription(endpoint, () => endpoint.close())
    },
    discard(token): void {
      if (isWorkerTtyDescriptorToken(token)) {
        if (token.transferId !== undefined) options.onReleaseTtyTransfer?.(token.transferId)
        return
      }
      if (isWorkerPipeDescriptorToken(token)) attachPipeEndpoint(token.endpoint, options).close()
      else if (options.fallback) options.fallback.discard(token)
      else throw new TypeError("unsupported worker descriptor token")
    },
  }
}

/**
 * Exec admission, on the page: retain an independent successor reference to the source's pipe
 * end that `token` describes, so the source can dispose its table before the successor starts.
 * Returns the successor's token, or `undefined` for a non-pipe token.
 */
export function retainSuccessorToken(
  token: unknown,
  pid: number,
  options: Pick<PipeOptions, "allocateShared">,
): WorkerPipeDescriptorToken | undefined {
  if (!isWorkerPipeDescriptorToken(token)) return undefined
  if (token.endpoint.pid !== pid) throw new TypeError("pipe descriptor belongs to another process")
  const endpoint = attachPipeEndpoint(token.endpoint, options).retainSuccessor()
  return { kind: NodeKinds.PIPE, endpoint: endpoint.handle() }
}

interface WorkerPipeHostBaseOptions {
  transport: WorkerProcessTransport
  /**
   * Publishes a new pipe to the page's canonical attach point before its endpoints reach guest
   * code: a guest image posts it on its attachment port, a page host attaches it directly.
   */
  notice?(handle: PipeEndpointHandle): void
  /** Pipe notices no longer travel on the Worker channel; see `notice`. */
  postMessage?: never
  fallback?: WorkerDescriptorCodec
  pipe?: Pick<PipeOptions, "capacity" | "maxWriters" | "maxReaders">
  checkActive?(): void
  interrupted?(): boolean
  /** How many buffers of closed pipes to ask back for new ones. None without it. */
  reuseLimit?: number
}

type WorkerPipeRegistry = PipePublicationRegistry | PipePublicationRegistryHandle
export type WorkerPipeHostOptions = WorkerPipeHostBaseOptions &
  (
    | { registry?: WorkerPipeRegistry; allocateShared?: never }
    | { registry: WorkerPipeRegistry; allocateShared: NonNullable<PipeOptions["allocateShared"]> }
  )

/** Guest-worker factory and codec composition, separate from the pipe-free ownership stub.
 * A controller without a closure observer can be collected after export.
 * Do not dispose it on creator exit: independent descendants may still hold its endpoints.
 */
export class WorkerPipeHost {
  readonly registry: PipePublicationRegistry
  private readonly pid: number
  private readonly directoryWake: Int32Array
  private readonly sharedDirectoryWake: boolean
  private readonly buffers?: OwnPipeBuffers
  constructor(private readonly options: WorkerPipeHostOptions) {
    if (options.allocateShared && !options.registry)
      throw new TypeError("tracked pipe allocation requires a supplied registry")
    const state = workerProcessState(options.transport)
    this.pid = state.pid
    this.directoryWake = state.wake
    if (isInstance(options.registry, PipePublicationRegistry)) this.registry = options.registry
    else if (options.registry) this.registry = attachPipePublicationRegistry(options.registry)
    else this.registry = new PipePublicationRegistry({ wake: state.wake })
    this.sharedDirectoryWake = sameWakeWord(this.registry.wake, state.wake)
    if (!options.registry) this.registry.registerProcess(this.pid)
    else if (this.registry.isRevoked(this.pid)) throw new Error("pipe process is revoked")
    if (options.reuseLimit) {
      this.buffers = new OwnPipeBuffers({
        allocateShared: options.allocateShared,
        registry: this.registry,
        limit: options.reuseLimit,
        checkActive: options.checkActive,
      })
    }
  }
  codec(
    fallback: WorkerDescriptorCodec | undefined = this.options.fallback,
    ttyTransport?: TtyEndpointTransport | (() => TtyEndpointTransport),
  ): WorkerDescriptorCodec {
    return createWorkerPipeCodec({
      fallback,
      allocateShared: this.options.allocateShared,
      checkActive: this.options.checkActive,
      interrupted: this.options.interrupted,
      directoryWake: this.directoryWake,
      ...(ttyTransport ? { ttyTransport } : {}),
    })
  }
  /** `publish` tells the page of the new pipe. It throws only when the page did not hear of it. */
  createPipe(
    publish?: (reader: PipeEndpoint, writer: PipeEndpoint) => void,
  ): readonly [PipeEndpoint, PipeEndpoint] {
    const controller = new PipeController({
      ...this.options.pipe,
      registry: this.registry,
      ...(this.buffers ? { buffers: this.buffers } : {}),
      allocateShared: this.options.allocateShared,
      checkActive: this.options.checkActive,
      interrupted: this.options.interrupted,
      sharedDirectoryWake: this.sharedDirectoryWake,
      bootstrapClaim: this.options.transport.bootstrapClaim,
    })
    let reader: PipeEndpoint | undefined, writer: PipeEndpoint | undefined
    let published = false
    try {
      reader = controller.retain(this.pid, PipeDirection.READ)
      writer = controller.retain(this.pid, PipeDirection.WRITE)
      // Publish before returning endpoints to guest code. No guest-created MessageChannel or
      // page reply lies on this synchronous path; the page observes closure.
      publish?.(reader, writer)
      published = true
      this.options.notice?.(reader.handle())
      return [reader, writer]
    } catch (error) {
      reader?.close()
      writer?.close()
      controller.dispose()
      // The page never heard of it, so it will not return the buffer.
      if (!published) returnPipeBuffer(controller.sharedHandle(), this.registry.wake)
      throw error
    }
  }
  /** Host capability, not a guest ABI: call only after process/job authority and default action
   * selection. It freezes even cursors on descendant-created pipes the page has not seen yet.
   */
  revokeProcess(pid: number): void {
    this.registry.revoke(pid)
  }
}

export interface WorkerPipeBrokerOptions extends Pick<PipeOptions, "allocateShared"> {
  /**
   * Mirrors the canonical attach point to the process owner's per-root pipe directory: a
   * register when `attach` creates a controller, a retire when `retire` removes one.
   */
  forward?: {
    register(root: number, pipe: PipeSharedHandle): void
    retire(root: number, id: string): void
  }
  /** Returns the buffers of retired pipes to the programs that made them. */
  returns?: PipeReturnSink
  /** Releases an unadopted TTY transfer hold when a token is discarded or a page proxy closes. */
  onReleaseTtyTransfer?(transferId: number): void
}
/** Physical lane incarnation that received a direct `MAP_PIPE` handle from the VFS kernel. */
export interface PipeRecipient {
  readonly pid: number
  readonly laneId: number
  readonly attachGeneration: number
}

/** What decides when a retired pipe's buffer may serve another pipe (Part A) and when physical
 * Workers, ProcessOwner, and VFS kernel have unmapped it for ledger accounting (Part B). */
export interface PipeReturnSink {
  /** The broker attached pipe `handle` under `root` (`ownerForwarded` if mirrored to ProcessOwner). */
  pipeAttached?(root: number | undefined, handle: PipeSharedHandle, ownerForwarded: boolean): void
  /** The broker dropped pipe `handle` of root `root`, whose every end has closed. */
  retired(root: number, handle: PipeSharedHandle): void
  /** The broker disposed while `id` was still attached, dropping its page-side controller. */
  brokerDisposed?(id: string, handle: PipeSharedHandle): void
  /** Whether pipe `id` retired and its buffer is not returned yet. */
  pending(id: string): boolean
  /** The fs kernel maps pipe `id` until `kernelUnmapped`. */
  kernelMapped(id: string): void
  kernelUnmapped(id: string, recipients?: readonly PipeRecipient[]): void
}
/** Attaching a pipe whose buffer may already serve another one: it has closed. */
const RETIRED_PIPE = { closed: true } as const
interface AttachedPipe {
  readonly controller: PipeController
  /** The authenticated root the first attach named, if any. */
  readonly root?: number
  /** Made for the fs kernel's FIFO holder: no process owner's pipe directory mirrors it. */
  readonly kernel?: true
}
interface ClosurePump {
  readonly wake: Int32Array
  readonly buffer: SharedArrayBuffer
  readonly byteOffset: number
  readonly pipes: Map<string, PipeController>
  stopped: boolean
}
/** One controller per pipe, identified across structured-cloned SAB wrappers by its stable id. */
export class WorkerPipeBroker {
  private readonly controllers = new Map<string, AttachedPipe>()
  private readonly closurePumps = new Map<SharedArrayBuffer, Map<number, ClosurePump>>()
  private disposed = false
  constructor(private readonly options: WorkerPipeBrokerOptions = {}) {}
  get size(): number {
    return this.controllers.size
  }
  /**
   * The canonical attach point. `root` is the root the caller authenticated: the image that
   * posted the notice, the process a descriptor is imported into, or the image launched with
   * this stderr. A pipe already closed is registered and retired in the same call. A handle that
   * arrives after its pipe retired attaches nothing.
   */
  attach(handle: PipeEndpointHandle, root?: number): Pick<PipeController, "closed"> {
    if (this.disposed) throw new Error("worker pipe broker is disposed")
    // A cached controller must not stand in for a retired image's handle to the same pipe.
    requireBootstrapClaim(handle)
    const existing = this.controllers.get(handle.id)
    if (existing) return existing.controller
    if (this.options.returns?.pending(handle.id) || !servesUse(handle)) return RETIRED_PIPE
    const controller = attachPipeController(handle, {
      allocateShared: this.options.allocateShared,
    })
    this.controllers.set(handle.id, {
      controller,
      ...(root === undefined ? {} : { root }),
    })
    const shared = pipeSharedHandle(handle)
    const ownerForwarded = root !== undefined && this.options.forward !== undefined
    this.options.returns?.pipeAttached?.(root, shared, ownerForwarded)
    if (root !== undefined) this.options.forward?.register(root, shared)
    if (controller.closed) this.retire(handle.id, controller)
    else this.watchClosure(handle.id, controller)
    return controller
  }
  /**
   * Receipt: the child's endpoint for a reservation the owner took, with a fresh lifetime
   * cell charged here. The reservation holds a reference, so its pipe is still attached.
   */
  bind(
    reservation: PipeReservation,
    fdflags: SharedArrayBuffer,
    descriptionId?: string,
  ): PipeEndpointHandle {
    const controller = this.pipe(reservation).controller
    const lifetime = (this.options.allocateShared ?? allocatePipeBuffer)(4)
    return controller.bind(reservation, lifetime, fdflags, descriptionId).handle()
  }
  /**
   * A new pipe for the fs kernel's FIFO holder, charged to root `root` and enrolled in `registry`,
   * the root's pipe registry. No process holds an end: the kernel reserves every end under the
   * holder pid, and no process owner reserves on it.
   */
  createKernelPipe(root: number, registry: PipePublicationRegistry): PipeSharedHandle {
    if (this.disposed) throw new Error("worker pipe broker is disposed")
    const controller = new PipeController({
      registry,
      allocateShared: this.options.allocateShared,
    })
    const id = controller.sharedHandle().id
    this.controllers.set(id, { controller, root, kernel: true })
    if (controller.closed) this.retire(id, controller)
    else this.watchClosure(id, controller)
    return controller.sharedHandle()
  }
  /** The kernel asks to map pipe `id`. False once the pipe retired: its buffer may be reused. */
  mapForKernel(id: string): boolean {
    if (this.options.returns?.pending(id)) return false
    this.options.returns?.kernelMapped(id)
    return true
  }
  /**
   * The kernel let go of pipe `id`. A kernel pipe no end was ever admitted to never retires idle,
   * so it is disposed here; one that closed has retired already.
   */
  releaseKernelPipe(id: string, recipients?: readonly PipeRecipient[]): void {
    this.options.returns?.kernelUnmapped(id, recipients)
    const attached = this.controllers.get(id)
    if (!attached?.kernel) return
    attached.controller.dispose()
    this.retire(id, attached.controller)
  }
  /** The root pipe `id` was attached for, if any. */
  rootOf(id: string): number | undefined {
    return this.controllers.get(id)?.root
  }
  /** Pipe `id`'s shared state while this broker serves it. */
  sharedHandle(id: string): PipeSharedHandle | undefined {
    const attached = this.controllers.get(id)
    if (!attached || attached.controller.closed) return undefined
    return attached.controller.sharedHandle()
  }
  /** Receipt refusal or teardown: drop a reservation no endpoint owns. */
  release(reservation: PipeReservation): void {
    this.pipe(reservation).controller.release(reservation)
  }
  private pipe(reservation: PipeReservation): AttachedPipe {
    const attached = this.controllers.get(reservation.pipeId)
    if (!attached) throw new Error("reserved pipe is not attached")
    return attached
  }
  /** Exec admission: the successor's own reference to a source pipe or PTY end. */
  retainSuccessor(token: unknown, pid: number) {
    return retainSuccessorToken(token, pid, this.options)
  }
  /** `root`: the root of the process the codec imports descriptors into. */
  codec(fallback?: WorkerDescriptorCodec, root?: number): WorkerDescriptorCodec {
    return createWorkerPipeCodec({
      fallback,
      allocateShared: this.options.allocateShared,
      onPipe: (handle) => {
        this.attach(handle, root)
      },
      onReleaseTtyTransfer: this.options.onReleaseTtyTransfer,
    })
  }
  pump(): void {
    for (const [id, { controller }] of this.controllers) {
      controller.sweepLifecycle()
      this.retire(id, controller)
    }
  }
  recoverReservations(owner: number): void {
    if (owner === 0) return
    for (const { controller } of this.controllers.values()) controller.recoverReservations(owner)
  }
  acknowledgeWorkerStopped(deadImageId: number): void {
    if (!deadImageId) return
    for (const { controller } of this.controllers.values())
      controller.acknowledgeWorkerStopped(deadImageId)
  }
  private watchClosure(id: string, controller: PipeController): void {
    const wake = controller.notification
    const buffer = typedArrayBuffer(wake) as SharedArrayBuffer
    const byteOffset = typedArrayByteOffset(wake)
    let byOffset = this.closurePumps.get(buffer)
    if (!byOffset) {
      byOffset = new Map()
      this.closurePumps.set(buffer, byOffset)
    }
    let pump = byOffset.get(byteOffset)
    let created = false
    if (!pump || pump.stopped) {
      pump = { wake, buffer, byteOffset, pipes: new Map(), stopped: false }
      byOffset.set(byteOffset, pump)
      created = true
    }
    pump.pipes.set(id, controller)
    if (created) void this.runClosurePump(pump)
  }
  private unwatchClosure(id: string, controller: PipeController): void {
    const wake = controller.notification
    const buffer = typedArrayBuffer(wake) as SharedArrayBuffer
    const byteOffset = typedArrayByteOffset(wake)
    const byOffset = this.closurePumps.get(buffer)
    const pump = byOffset?.get(byteOffset)
    if (!pump) return
    pump.pipes.delete(id)
    if (pump.pipes.size > 0 || pump.stopped) return
    pump.stopped = true
    byOffset!.delete(byteOffset)
    if (byOffset!.size === 0) this.closurePumps.delete(buffer)
  }
  private async runClosurePump(pump: ClosurePump): Promise<void> {
    while (!this.disposed && !pump.stopped && pump.pipes.size > 0) {
      const observed = atomicsLoad(pump.wake, 0)
      for (const [id, controller] of pump.pipes) {
        if (this.disposed || pump.stopped) return
        controller.sweepLifecycle()
        if (controller.closed) this.retire(id, controller)
      }
      if (this.disposed || pump.stopped || pump.pipes.size === 0) return
      await waitChangedMacrotask(pump.wake, observed)
    }
  }
  private retire(id: string, controller: PipeController): void {
    // EOF is not terminal: readers may still drain committed bytes, and inherited child
    // endpoints outlive their creator. Only the shared all-references-closed state retires.
    const attached = this.controllers.get(id)
    // Attached first: the buffer of a pipe that has retired may serve another one.
    if (attached?.controller !== controller || !controller.closed) return
    this.unwatchClosure(id, controller)
    this.controllers.delete(id)
    controller.dispose()
    if (attached.root === undefined || attached.kernel) return
    this.options.returns?.retired(attached.root, controller.sharedHandle())
    this.options.forward?.retire(attached.root, id)
  }
  /** Embeddings stop their task's consumers first. Disposing a shared pipe while a background
   * descendant still uses it would revoke that independent process's endpoints as well.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const byOffset of this.closurePumps.values()) {
      for (const pump of byOffset.values()) pump.stopped = true
    }
    this.closurePumps.clear()
    for (const [id, attached] of this.controllers) {
      attached.controller.dispose()
      if (!attached.kernel) {
        this.options.returns?.brokerDisposed?.(id, attached.controller.sharedHandle())
      }
    }
    this.controllers.clear()
  }
}
