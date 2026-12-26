import type { DisplaySurface } from "./owner.js"
import { GPU_SURFACE_LIMIT } from "./protocol.js"
import {
  ServiceMessageType,
  type GpuBindingOperation,
  type GpuBindingKey,
  type GpuBindingRequest,
} from "./service-protocol.js"

export interface DisplayGpuBinding {
  /** SurfaceSourceWaffle id valid only on this image's primary connection. */
  readonly id: number
  readonly resizeGeneration: number
  /**
   * Resolves once the compositor is done with the frame's buffer: after it was published, or on a
   * mailbox surface once the frame was replaced or is valid with a newer one staged after it.
   * If a held frame fails, is abandoned or is cancelled, the binding rejects its commit,
   * even if the compositor sends it later.
   * An early success stands even if publication fails or the window is unmapped.
   */
  commit(ticket: number): Promise<void>
  abandon(ticket: number): Promise<void>
  dispose(): Promise<void>
}

export interface DisplayGpuClient {
  readonly pid: number
  /** Which program of its process, as a local socket's peer has it. The first has 1, each `exec` adds one, and a forked child has 0. */
  readonly generation: number
  /**
   * Aborts once this connection ends: guest close, exit or exec, grant or session revocation,
   * display service retirement or display disposal.
   */
  readonly signal: AbortSignal
  bind(surface: DisplaySurface, resizeGeneration: number): Promise<DisplayGpuBinding>
}

interface Reservation {
  readonly key: GpuBindingKey
  removing?: Promise<void>
}

interface Pending {
  readonly reservation: Reservation
  readonly result: ReturnType<typeof Promise.withResolvers<void>>
}

/** Page-side reservations cover transfer, acknowledgement and removal on the same worker port. */
export class GpuBindings {
  readonly #active = new Map<number, Reservation>()
  readonly #pending = new Map<number, Pending>()
  #nextRequest = 1

  constructor(
    private readonly post: (request: GpuBindingRequest) => void,
    private readonly attach: (surface: DisplaySurface) => number,
  ) {}

  holds(id: number): boolean {
    return this.#active.has(id)
  }

  async bind(
    grant: number,
    connection: number,
    surface: DisplaySurface,
    resizeGeneration: number,
  ): Promise<DisplayGpuBinding> {
    if (!Number.isSafeInteger(resizeGeneration) || resizeGeneration < 1)
      throw new RangeError("Invalid GPU resize generation")
    const id = surface.id
    if (this.#active.has(id) || this.#active.size >= GPU_SURFACE_LIMIT)
      throw new Error("GPU binding unavailable")
    const binding = this.attach(surface)
    const key = { grant, connection, id, binding, resizeGeneration }
    const reservation = { key }
    this.#active.set(id, reservation)
    try {
      await this.#send(reservation, { type: ServiceMessageType.gpuBind })
      if (this.#active.get(id) !== reservation) throw new Error("GPU binding revoked")
    } catch (error) {
      this.#forget(reservation)
      throw error
    }
    return Object.freeze({
      id: binding,
      resizeGeneration,
      commit: (ticket: number) =>
        this.#send(reservation, { type: ServiceMessageType.gpuCommit, ticket }),
      abandon: (ticket: number) =>
        this.#send(reservation, { type: ServiceMessageType.gpuAbandon, ticket }),
      dispose: () => this.#remove(reservation),
    })
  }

  #remove(reservation: Reservation): Promise<void> {
    if (this.#active.get(reservation.key.id) !== reservation) return Promise.resolve()
    reservation.removing ??= this.#send(reservation, {
      type: ServiceMessageType.gpuUnbind,
    }).finally(() => this.#forget(reservation))
    return reservation.removing
  }

  #send(reservation: Reservation, operation: GpuBindingOperation): Promise<void> {
    if (this.#active.get(reservation.key.id) !== reservation || reservation.removing)
      return Promise.reject(new Error("GPU binding revoked"))
    const requestId = this.#nextRequest++
    const result = Promise.withResolvers<void>()
    this.#pending.set(requestId, { reservation, result })
    try {
      this.post({ ...reservation.key, ...operation, requestId })
    } catch (error) {
      this.#pending.delete(requestId)
      result.reject(error)
    }
    return result.promise
  }

  reply(requestId: number, ok: boolean): void {
    const entry = this.#pending.get(requestId)
    if (!entry) return
    this.#pending.delete(requestId)
    if (ok) entry.result.resolve()
    else entry.result.reject(new Error("GPU binding or frame unavailable"))
  }

  #forget(reservation: Reservation): void {
    if (this.#active.get(reservation.key.id) !== reservation) return
    this.#active.delete(reservation.key.id)
    for (const [id, entry] of this.#pending) {
      if (entry.reservation === reservation) this.reply(id, false)
    }
  }

  disposeSurface(id: number): void {
    const reservation = this.#active.get(id)
    if (reservation) this.#forget(reservation)
  }

  revoke(grant: number, connection?: number): void {
    for (const reservation of this.#active.values()) {
      const key = reservation.key
      if (key.grant !== grant || (connection !== undefined && key.connection !== connection))
        continue
      this.#forget(reservation)
    }
  }
}
