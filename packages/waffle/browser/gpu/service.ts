import { settleGraphicsOpen, validGraphicsOpen } from "../display/open.js"
import {
  OpenControl,
  OpenStatus,
  RECORD_RING_HEADER_BYTES,
  type GraphicsOpen,
} from "../display/protocol.js"
import {
  ServiceMessageType,
  type GpuBindingRequest,
  type DisplayPresentationTarget,
  type DisplayServiceReply,
} from "../display/service-protocol.js"
import { ServiceRun, type ServiceAccess } from "../display/service-readers.js"
import { ConnectionAccess, accessed } from "./access.js"
import { GpuConnection, GpuScheduler } from "./scheduler.js"
import { RecordRing } from "./ring.js"
import {
  GPU_COMMAND_HEADER_BYTES,
  GPU_COMPLETION_HEADER_BYTES,
} from "../display/generated/graphics-layout.js"
import { GPU_CONNECTION_LIMIT, GPU_ERRNO, GPU_TERMINAL, ServiceCredit } from "./protocol.js"
import { ENOTSUP } from "../../core/control/errno.js"
import { GpuSurfaces, type SurfaceConnection } from "./surfaces.js"
import type { SurfaceTarget } from "./replay.js"

interface ConnectionOwner {
  readonly grant: number
  readonly access: ConnectionAccess
  reason: number | undefined
  phase: "live" | "sealed" | "settling" | "retired" | "retained"
  readonly id: number
  readonly control: Int32Array
  readonly open: GraphicsOpen
  readonly connection: GpuConnection
  readonly surfaces: SurfaceConnection
  waiting: boolean
}

interface GrantOwner {
  readonly access: ConnectionAccess
  readonly opening: Set<GraphicsOpen>
  phase: "live" | "sealed" | "settling" | "ready-to-ack" | "retired" | "retained"
}

export type GpuServiceMessage =
  | {
      readonly type: typeof ServiceMessageType.open
      readonly grant: number
      readonly open: GraphicsOpen
      readonly surfaces: readonly { readonly id: number }[]
    }
  | { readonly type: typeof ServiceMessageType.close; readonly grant: number; readonly id: number }
  | { readonly type: typeof ServiceMessageType.revoke; readonly grant: number }

export interface GpuServiceOptions {
  readonly access: ServiceAccess
  readonly presentation?: DisplayPresentationTarget
  readonly root?: object
  readonly createTaskChannel?: () => MessageChannel
}

const emptyPresentation: DisplayPresentationTarget = Object.freeze({
  isLive: () => false,
  visibleBytes: () => 0,
  stage(_id: number, bitmap: ImageBitmap) {
    bitmap.close()
    throw new Error("Display presentation target unavailable")
  },
  wipe() {},
  registerFrameListener() {
    throw new Error("Display presentation target unavailable")
  },
  registerCleanupHook() {
    throw new Error("Display presentation target unavailable")
  },
})

/** Dedicated WebGPU replay service loaded lazily by the display worker on first GPU open. */
export class GpuService {
  readonly #grants = new Map<number, GrantOwner>()
  readonly #connections = new Map<string, ConnectionOwner>()
  readonly #scheduler = new GpuScheduler()
  readonly #credit = new ServiceCredit()
  readonly #surfaces: GpuSurfaces
  readonly #tasks: MessageChannel
  readonly #root: object | undefined
  #slices = 0
  #scheduled = false
  #live = true
  #disposing = false
  #disposal: Promise<void> | undefined
  #disposed: (() => void) | undefined
  #rejectDispose: ((error: unknown) => void) | undefined
  readonly #failures: unknown[] = []

  constructor(
    readonly send: (message: DisplayServiceReply) => void,
    private readonly options: GpuServiceOptions,
  ) {
    this.#tasks = options.createTaskChannel ? options.createTaskChannel() : new MessageChannel()
    this.#surfaces = new GpuSurfaces(options.presentation ?? emptyPresentation)
    this.#root = accessed(
      options.access,
      undefined as object | undefined,
      () => options.root ?? nativeRoot(),
    )
    this.#tasks.port1.onmessage = () => this.#turn()
  }

  receive(message: GpuServiceMessage): void {
    this.options.access.run(() => {
      this.#receive(message)
      return undefined
    })
  }

  admitOpen(grantId: number, open: GraphicsOpen, surfaceIds: readonly number[]): boolean {
    let admitted = false
    this.options.access.run(() => {
      if (!this.#live || this.#disposing) return
      admitted = this.#admitOpen(grantId, open, surfaceIds)
      return undefined
    })
    return admitted
  }

  closeConnection(grantId: number, id: number): void {
    this.options.access.run(() => {
      if (!this.#live || this.#disposing) return
      this.#close(grantId, id, GPU_TERMINAL.closed)
      return undefined
    })
  }

  revokeGrant(grantId: number): void {
    this.options.access.run(() => {
      if (!this.#live || this.#disposing) return
      this.#revoke(grantId)
      return undefined
    })
  }

  binding(request: GpuBindingRequest, reply: (ok: boolean) => void): void {
    const owner = this.#connections.get(key(request.grant, request.connection))
    if (!owner || owner.phase !== "live") return reply(false)
    try {
      const ran = owner.access.run(() => {
        owner.surfaces.binding(request, reply)
        return undefined
      })
      if (ran === ServiceRun.closed) reply(false)
    } catch {
      reply(false)
      this.#seal(owner, GPU_TERMINAL.service)
    }
  }

  /** Dispose just the window. Its image may still be serving other surfaces or compute. */
  invalidateSurface(surfaceId: number): readonly number[] {
    const grants = new Set<number>()
    for (const owner of this.#connections.values()) {
      if (owner.phase !== "live") continue
      try {
        if (owner.surfaces.remove(surfaceId)) grants.add(owner.grant)
      } catch {
        grants.add(owner.grant)
        this.#seal(owner, GPU_TERMINAL.service)
      }
    }
    return Array.from(grants)
  }

  isGrantActive(grantId: number): boolean {
    const grant = this.#grants.get(grantId)
    if (!grant) return false
    if (grant.access.active) return true
    for (const owner of this.#connections.values()) {
      if (owner.grant === grantId && owner.access.active) return true
    }
    return false
  }

  markGrantRetained(grantId: number): void {
    this.#grant(grantId).phase = "retained"
    this.send({ type: ServiceMessageType.retirementFailed, grant: grantId })
  }

  #receive(message: GpuServiceMessage): void {
    if (!this.#live || this.#disposing) return
    switch (message.type) {
      case ServiceMessageType.open:
        this.#admitOpen(
          message.grant,
          message.open,
          message.surfaces.map((surface) => surface.id),
        )
        return
      case ServiceMessageType.close:
        this.#close(message.grant, message.id, GPU_TERMINAL.closed)
        return
      case ServiceMessageType.revoke:
        this.#revoke(message.grant)
        return
      default: {
        const exhaustive: never = message
        throw new Error(String(exhaustive))
      }
    }
  }

  #grant(id: number): GrantOwner {
    let grant = this.#grants.get(id)
    if (!grant) {
      grant = {
        phase: "live",
        access: new ConnectionAccess(this.options.access, () => this.#schedule()),
        opening: new Set(),
      }
      this.#grants.set(id, grant)
    }
    return grant
  }

  #admitOpen(grantId: number, open: GraphicsOpen, surfaceIds: readonly number[]): boolean {
    const grant = this.#grant(grantId)
    if (grant.phase !== "live") return false
    // A guest can close one connection and open the next before the turn that would retire the
    // first. The closed one must not hold a connection slot or heap credit against the new one.
    this.#retireSealed()
    grant.opening.add(open)
    let admitted = false
    grant.access.run(() => {
      admitted = this.#open(grantId, open, surfaceIds, grant)
      if (grant.access.live) grant.opening.delete(open)
      return undefined
    })
    return admitted
  }

  #open(
    grantId: number,
    open: GraphicsOpen,
    surfaceIds: readonly number[],
    grant: GrantOwner,
  ): boolean {
    const valid = validGraphicsOpen(
      open,
      open.commands.byteLength - RECORD_RING_HEADER_BYTES,
      open.replies.byteLength - RECORD_RING_HEADER_BYTES,
    )
    if (!valid) {
      grant.opening.delete(open)
      return false
    }
    if (!grant.access.live) return false
    for (const id of surfaceIds) {
      if (!this.#surfaces.presentation.isLive(id)) {
        settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.service, true)
        return false
      }
    }
    const control = new Int32Array(open.control)
    if (Atomics.load(control, OpenControl.status) !== OpenStatus.pending) {
      settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.revoked, true)
      return false
    }
    if (!this.#root) {
      settleGraphicsOpen(open, -ENOTSUP, GPU_TERMINAL.service, true)
      return false
    }
    if (
      this.#connections.size >= GPU_CONNECTION_LIMIT ||
      this.#connections.has(key(grantId, open.id))
    ) {
      settleGraphicsOpen(open, GPU_ERRNO.resource, GPU_TERMINAL.resource, true)
      return false
    }
    return this.#createConnection(grantId, open, surfaceIds, grant, control)
  }

  #createConnection(
    grantId: number,
    open: GraphicsOpen,
    surfaceIds: readonly number[],
    grant: GrantOwner,
    control: Int32Array,
  ): boolean {
    let connection: GpuConnection | undefined
    const access = new ConnectionAccess(grant.access, () => this.#schedule(), this.options.access)
    const retire = (reason: number) => this.#close(grantId, open.id, reason)
    try {
      const commands = new RecordRing(open.commands, GPU_COMMAND_HEADER_BYTES),
        replies = new RecordRing(open.replies, GPU_COMPLETION_HEADER_BYTES)
      const target: { root: object; surfaces?: SurfaceTarget } = { root: this.#root! }
      connection = new GpuConnection(commands, replies, target, this.#credit, {
        arena: new Uint8Array(open.arena),
        access,
        settlementAccess: access.cleanup,
        requestRetirement: retire,
      })
      const surfaces = (target.surfaces = this.#surfaces.connection(
        surfaceIds,
        connection.completions,
      ))
      const owner: ConnectionOwner = {
        grant: grantId,
        access,
        phase: "live",
        reason: undefined,
        id: open.id,
        control,
        open,
        connection,
        surfaces,
        waiting: false,
      }
      this.#connections.set(key(grantId, open.id), owner)
      grant.opening.delete(open)
      this.#scheduler.add(connection)
      if (!grant.access.live) return false
      if (
        Atomics.compareExchange(
          control,
          OpenControl.status,
          OpenStatus.pending,
          OpenStatus.open,
        ) !== OpenStatus.pending
      ) {
        this.#seal(owner, GPU_TERMINAL.revoked)
        return false
      }
      Atomics.notify(control, OpenControl.status)
      this.#schedule()
      return true
    } catch {
      access.seal()
      access.settle(() => {
        connection?.completions.finishRetirement(GPU_TERMINAL.service)
        return undefined
      })
      settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.service, true)
      return false
    }
  }

  #schedule(): void {
    if (this.#scheduled || !this.#live) return
    this.#scheduled = true
    this.#tasks.port2.postMessage(null)
  }

  #turn(): void {
    this.#scheduled = false
    this.options.access.run(() => {
      this.#admittedTurn()
      return undefined
    })
  }

  #admittedTurn(): void {
    if (!this.#live) return
    this.#slices++
    this.#retireQueued()
    if (!this.#live) return
    const progress = this.#scheduler.turn()
    for (const owner of Array.from(this.#connections.values())) {
      if (owner.phase !== "live") continue
      const state = owner.connection.state
      if (state.kind === "terminal") {
        this.#seal(owner, state.reason)
        continue
      }
      this.#arm(owner)
    }
    if (progress) this.#schedule()
  }

  #arm(owner: ConnectionOwner): void {
    if (owner.waiting || owner.phase !== "live") return
    const ring = owner.connection.commands
    const seen = ring.sequence()
    const wait = ring.waitAsync(seen, 10)
    if (!wait.async) {
      this.#schedule()
      return
    }
    owner.waiting = true
    void wait.value.then(() => {
      owner.access.run(() => {
        owner.waiting = false
        if (this.#connections.get(key(owner.grant, owner.id)) === owner) this.#schedule()
        return undefined
      })
    })
  }

  #close(grant: number, id: number, reason: number): void {
    const owner = this.#connections.get(key(grant, id))
    if (owner) this.#seal(owner, reason)
  }

  #seal(owner: ConnectionOwner, reason: number): void {
    if (owner.phase !== "live") return
    owner.reason = reason
    owner.phase = "sealed"
    owner.access.seal()
    this.#scheduler.remove(owner.connection)
    this.#schedule()
  }

  #revoke(id: number): void {
    const grant = this.#grant(id)
    if (grant.phase !== "live") return
    grant.phase = "sealed"
    grant.access.seal()
    for (const owner of this.#connections.values()) {
      if (owner.grant === id) this.#seal(owner, GPU_TERMINAL.revoked)
    }
    this.#schedule()
  }

  #retireQueued(): void {
    // Capture the ack set before cleanup. Cleanup can reenter receive(), but cannot ack inline.
    const acknowledgements = Array.from(this.#grants).filter(
      ([, grant]) => grant.phase === "ready-to-ack",
    )
    this.#retireSealed()
    for (const [id, grant] of this.#grants) this.#readyGrant(id, grant)
    for (const [id, grant] of acknowledgements) {
      if (grant.phase !== "ready-to-ack" || grant.access.active || grant.opening.size) continue
      grant.phase = "retired"
      this.send({ type: ServiceMessageType.retired, grant: id })
    }
    if (
      this.#disposing &&
      (!this.#connections.size ||
        Array.from(this.#connections.values()).every((owner) => owner.phase === "retained"))
    )
      this.#finishDispose()
  }

  #retireSealed(): void {
    const retiring = Array.from(this.#connections.values()).filter(
      (owner) => owner.phase === "sealed",
    )
    for (const owner of retiring) {
      // Cleanup of an earlier owner can admit an open, which retires the rest of this list.
      if (owner.phase !== "sealed") continue
      if (owner.access.active || this.#grant(owner.grant).access.active) continue
      this.#retire(owner)
    }
  }

  #readyGrant(id: number, grant: GrantOwner): void {
    if (grant.phase !== "sealed" || grant.access.active) return
    for (const open of grant.opening)
      settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.revoked, true)
    grant.opening.clear()
    const owned = Array.from(this.#connections.values()).filter((owner) => owner.grant === id)
    if (owned.some((owner) => owner.phase === "retained")) {
      grant.phase = "retained"
      return
    }
    if (owned.length) return
    grant.phase = "ready-to-ack"
    this.#schedule()
  }

  #retire(owner: ConnectionOwner): void {
    owner.phase = "settling"
    const reason = owner.reason ?? GPU_TERMINAL.closed
    try {
      this.#cleanupConnection(owner, reason)
      const selected =
        new RecordRing(owner.open.commands, GPU_COMMAND_HEADER_BYTES).terminal()?.reason ?? reason
      Atomics.store(owner.control, OpenControl.reason, selected)
      const previous = Atomics.load(owner.control, OpenControl.status)
      if (previous >= 0)
        Atomics.compareExchange(
          owner.control,
          OpenControl.status,
          previous,
          selected === GPU_TERMINAL.resource ? GPU_ERRNO.resource : GPU_ERRNO.terminal,
        )
      Atomics.notify(owner.control, OpenControl.status)
      owner.phase = "retired"
      this.#connections.delete(key(owner.grant, owner.id))
      this.send({ type: ServiceMessageType.closed, grant: owner.grant, id: owner.id })
    } catch (error) {
      owner.phase = "retained"
      this.#failures.push(error)
      this.send({ type: ServiceMessageType.retirementFailed, grant: owner.grant })
    }
  }

  #cleanupConnection(owner: ConnectionOwner, reason: number): void {
    // Detach callbacks before cleanup, but keep surface handles valid for replay release.
    owner.surfaces.stopPublishing()
    const failures: unknown[] = []
    try {
      owner.access.settle(() => {
        owner.connection.completions.finishRetirement(reason)
        return undefined
      })
    } catch (error) {
      failures.push(error)
    }
    try {
      owner.surfaces.dispose()
    } catch (error) {
      failures.push(error)
    }
    if (failures.length) throw new AggregateError(failures, "GPU connection cleanup failed")
  }

  snapshot() {
    return {
      connections: this.#connections.size,
      devicesLive: Array.from(this.#connections.values()).reduce(
        (sum, owner) => sum + owner.connection.replay.devicesLive,
        0,
      ),
      slices: this.#slices,
      cleanupFailures: this.#failures.length,
      heapBytes: this.#credit.used,
      ...this.#surfaces.snapshot(),
    }
  }

  dispose(): Promise<void> {
    if (this.#disposal) return this.#disposal
    this.#disposal = new Promise<void>((resolve, reject) => {
      this.#disposed = resolve
      this.#rejectDispose = reject
    })
    void this.#disposal.catch(() => {})
    this.#disposing = true
    const admitted = this.options.access.run(() => {
      for (const id of this.#grants.keys()) this.#revoke(id)
      for (const owner of this.#connections.values()) this.#seal(owner, GPU_TERMINAL.service)
      this.#schedule()
      return undefined
    })
    if (admitted === ServiceRun.closed) {
      // No transport access is allowed here, including effectful completion getters.
      for (const owner of this.#connections.values()) this.#abandonOwner(owner)
      this.#finishDispose()
    }
    return this.#disposal
  }

  #abandonOwner(owner: ConnectionOwner): void {
    if (owner.phase === "retained") return
    owner.access.seal()
    try {
      owner.connection.completions.abandon()
      this.#connections.delete(key(owner.grant, owner.id))
    } catch (error) {
      owner.phase = "retained"
      this.#failures.push(error)
    }
  }

  #finishDispose(): void {
    this.#live = false
    this.#tasks.port1.close()
    this.#tasks.port2.close()
    if (this.#failures.length)
      this.#rejectDispose?.(new AggregateError(this.#failures, "GPU service cleanup retained"))
    else this.#disposed?.()
  }
}

export function createGpuService(
  send: (message: DisplayServiceReply) => void,
  options: GpuServiceOptions,
): GpuService {
  return new GpuService(send, options)
}

function key(grant: number, id: number): string {
  return `${grant}:${id}`
}

/** The narrow `navigator.gpu` facade replay sees as its root instance. */
export function nativeRoot(): object | undefined {
  const gpu = globalThis.navigator?.gpu
  if (!gpu) return undefined
  return {
    get wgslLanguageFeatures() {
      return gpu.wgslLanguageFeatures
    },
    requestAdapter(options?: GPURequestAdapterOptions) {
      return gpu.requestAdapter(options)
    },
    getPreferredCanvasFormat() {
      return gpu.getPreferredCanvasFormat()
    },
  }
}
