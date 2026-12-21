import { COMPANION_TRANSFER_BYTES } from "../../../core/control/companion-transfer.js"
import { PARK_LANE_BYTES } from "../../../core/control/park-lane.js"
import { SLEEP_CONTROL_BYTES } from "../../../core/control/sleep.js"
import type { BufferShape } from "../../../memory/charges.js"
import {
  bytes,
  type AttachHeadroom,
  type ProcessPlan,
  type RuntimeReservations,
  type Ticket,
} from "../../../memory/reservations.js"
import { EXEC_COMPLETION_BYTES } from "../../../proc/exec.js"
import {
  VFS_CELL_BYTES,
  VFS_LANE_BYTES,
  VFS_SLOT_TABLE_BYTES,
} from "../../../vfs/runtime-bridge.js"
import type { MainCompanionPlan } from "../worker-plan.js"

export interface MainImageRequest {
  /** Only prepared spawns, restores and wakes know the module before VFS attachment. */
  readonly module?: WebAssembly.Module
  readonly attachShapes: readonly BufferShape[]
  readonly companion?: MainCompanionPlan
  readonly sleepControl: boolean
  readonly restore?: boolean
  readonly wake?: boolean
  /** The launch attached its filesystem lane before its program was known. */
  readonly laneAttached?: boolean
  readonly signal?: AbortSignal
}

const fixed = (length: number): BufferShape => ({ kind: "fixed-buffer", length: bytes(length) })

/** Construction of all five backings precedes the filesystem's first await. */
const laneShapes = [
  fixed(PARK_LANE_BYTES),
  fixed(VFS_LANE_BYTES),
  fixed(VFS_SLOT_TABLE_BYTES),
  fixed(VFS_CELL_BYTES),
  fixed(VFS_CELL_BYTES),
]
const imageWords = [
  fixed(BigInt64Array.BYTES_PER_ELEMENT),
  fixed(Int32Array.BYTES_PER_ELEMENT),
  fixed(EXEC_COMPLETION_BYTES),
]

export function imageShapes(request: MainImageRequest): BufferShape[] {
  const shapes = imageWords.concat(request.attachShapes)
  if (request.sleepControl) shapes.push(fixed(SLEEP_CONTROL_BYTES))
  if (request.restore) shapes.push(fixed(Int32Array.BYTES_PER_ELEMENT))
  const transfer = request.module ? request.companion?.transferBytes : COMPANION_TRANSFER_BYTES
  if (transfer) shapes.push(fixed(transfer))
  return shapes
}

export interface LaunchTransfer {
  readonly ticket?: Ticket
  readonly companion?: MainCompanionPlan
  readonly attachHeadroom: AttachHeadroom
  readonly selfRollback?: boolean
}

export interface AdmittedLaunchReservation {
  /** Transfer the VFS and park bytes during synchronous backing creation. */
  attach<T>(create: () => T): T
  /** Abort an unclaimed launch. After transfer the launcher owns all settlement. */
  release(): void
}

/** An exec successor already owns its ticket, controls, and staged lane. */
export const existingReservation: AdmittedLaunchReservation = {
  attach: (create) => create(),
  release() {},
}

/** Single-use ownership across the asynchronous interval between VFS attach and launch. */
export class PendingLaunch implements AdmittedLaunchReservation {
  private lane?: AttachHeadroom
  private image?: AttachHeadroom
  private ticket?: Ticket

  constructor(
    private readonly reservations: RuntimeReservations,
    private readonly request: MainImageRequest,
    plan: ProcessPlan,
    shapes: readonly BufferShape[],
    private readonly finish: () => void,
  ) {
    // Plan the full charge once so the ledger picks a feasible eviction set for the whole
    // image. The split below is synchronous and never publishes an intermediate balance.
    const lane = request.laneAttached ? undefined : laneShapes
    const whole = reservations.reserveBuffers(lane?.concat(shapes) ?? shapes, { plan })
    try {
      whole.consume(() => {
        if (lane) this.lane = reservations.reserveBuffers(lane, { selfRollback: request.wake })
        if (request.module) this.ticket = reservations.admit(plan, { selfRollback: request.wake })
        this.image = reservations.reserveBuffers(shapes, {
          plan: this.ticket ? undefined : plan,
          selfRollback: request.wake,
        })
      })
    } catch (error) {
      this.lane?.release()
      this.ticket?.abort()
      throw error
    }
  }

  get booting(): boolean {
    return this.request.sleepControl && !this.request.wake
  }

  attach<T>(create: () => T): T {
    const lane = this.lane
    if (!lane) throw new Error("Launch lane reservation already consumed")
    this.lane = undefined
    return lane.consume(create)
  }

  launch<T>(module: WebAssembly.Module, allocate: (transfer: LaunchTransfer) => T): T {
    const { image, request, ticket } = this
    if (!image || this.lane) throw new Error("Launch has no attached reservation")
    this.image = undefined
    this.ticket = undefined
    let headroom: AttachHeadroom | undefined
    try {
      const result = image.consume(() => {
        if (request.module && request.module !== module)
          throw new Error("Launch reservation belongs to another module")
        // Keep the final synchronous attach funded through image construction. The restore
        // registration word is allocated just before attach, and the companion before publish.
        const shapes = request.sleepControl
          ? request.attachShapes.concat(fixed(SLEEP_CONTROL_BYTES))
          : request.attachShapes
        headroom = this.reservations.reserveBuffers(shapes, { selfRollback: request.wake })
        return allocate({
          ticket,
          companion: request.companion,
          attachHeadroom: headroom,
          selfRollback: request.wake,
        })
      })
      this.finish()
      return result
    } catch (error) {
      headroom?.release()
      ticket?.abort()
      this.finish()
      throw error
    }
  }

  release(): void {
    if (!this.image) return
    this.lane?.release()
    this.lane = undefined
    this.image.release()
    this.image = undefined
    this.ticket?.abort()
    this.ticket = undefined
    this.finish()
  }
}
