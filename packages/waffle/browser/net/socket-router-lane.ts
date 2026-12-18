// One guest Worker's socket lane as the router holds it, and what every lane op shares:
// cancellation, the reply write, the claim around an op, and the endpoint waits.
import type { ProcessContextRef } from "../../vfs/worker/protocol.js"
import { EAGAIN, ECANCELED } from "../../core/control/errno.js"
import type { KernelSocketEndpoint, KernelSocketTable, PeerImage } from "./endpoints.js"
import { EndpointWake, OpInterrupt } from "./net-constants.js"
import type { NetworkEgress } from "./outbound.js"
import {
  CLAIM_CANCELLED,
  CLAIM_CONTENDED,
  settleContendedClaim,
  type ClaimAttempt,
  type ClaimedSocket,
} from "./socket-claim.js"
import { NET_CANCEL_CLEAR, NET_WORD_CANCEL } from "./socket-lane-layout.js"
import { writeReplyAddress, type LaneReply } from "./socket-router-datagram.js"
import {
  doneReply,
  restartReply,
  writeLaneReply,
  type CallDeadline,
  type LaneImage,
  type ReplySpec,
  type SocketKernelBridge,
} from "./socket-router-helpers.js"

export interface ActiveProcessContext extends ProcessContextRef {
  /** Read at each operation that captures outbound authority (a TCP connect). */
  readonly egress: NetworkEgress | undefined
  /** Absent while a fork child borrows the parent's image before exec or exit. */
  readonly image?: LaneImage
}

/** The lane image's identity at this moment, or none. */
export function snapshotImage(lane: AttachedLane): PeerImage | undefined {
  const image = lane.activeContext.image
  if (!image) return undefined
  return Object.freeze({
    generation: image.generation,
    graphicsEligible: image.graphicsEligible(),
  })
}

export function contextRef(lane: AttachedLane): ProcessContextRef {
  const { contextKey, contextIncarnation } = lane.activeContext
  return { contextKey, contextIncarnation }
}

export interface ActiveOpControl {
  readonly seq: number
  cancelled: boolean
  onCancel?: () => void
}

interface PeekSnapshotState {
  readonly bytes: Uint8Array
  offset: number
  readonly endpointId: number
}

/**
 * A send of several frames, between two of them. It keeps its claim, so every frame goes to the
 * socket the call started on, whatever another thread puts at the descriptor meanwhile.
 */
interface HeldSend {
  readonly callId: number
  readonly claimed: ClaimedSocket
}

export interface AttachedLane {
  readonly laneId: number
  readonly ownerToken: number
  readonly imageKey: number | undefined
  readonly pinIndex: number
  readonly slotTable: Int32Array
  readonly port: MessagePort
  readonly words: Int32Array
  readonly lanePark: Int32Array
  readonly park: Int32Array
  readonly pollNotify: Int32Array
  readonly payload: Uint8Array
  readonly parentContext: ActiveProcessContext
  activeContext: ActiveProcessContext
  forkFenced: boolean
  /**
   * Set when the lane detaches. A disposing router detaches every lane before it yields, so an op
   * checks only this flag to learn that its lane or the whole router stopped serving.
   */
  detached: boolean
  activeOp: Promise<void> | undefined
  activeControl: ActiveOpControl | undefined
  peekState: PeekSnapshotState | undefined
  sendCallDeadline: CallDeadline | undefined
  heldSend: HeldSend | undefined
  recvCallDeadline: CallDeadline | undefined
  externalPollWake: Int32Array | undefined
  readonly pollWatches: Map<number, () => void>
  detachPromise: Promise<void> | undefined
}

/** What the router lends a lane op: the endpoint table, the fs kernel and its descriptor claim. */
export interface SocketOpServices {
  readonly rights: import("./socket-rights.js").TransferLedger
  readonly sockets: KernelSocketTable
  readonly fs: SocketKernelBridge
  /** Pin the request's descriptor slot; refused once the lane is fenced or stopped serving. */
  readonly claim: (lane: AttachedLane, requiredAccess: number) => ClaimAttempt
}

export function isOpCancelled(lane: AttachedLane, control: ActiveOpControl): boolean {
  if (control.cancelled || lane.detached) return true
  if (Atomics.load(lane.words, NET_WORD_CANCEL) !== NET_CANCEL_CLEAR) {
    control.cancelled = true
    return true
  }
  return false
}

/** Why a parked op stopped: its lane detached, or the guest cancelled it. */
export function interruptOf(lane: AttachedLane): OpInterrupt {
  return lane.detached ? OpInterrupt.Detached : OpInterrupt.Cancelled
}

export function writeReply(lane: AttachedLane, reply: LaneReply, useLanePark = false): void {
  writeReplyAddress(lane.words, reply)
  writeLaneReply(lane.words, useLanePark ? lane.lanePark : lane.park, lane.payload, reply)
}

/** Take the claim of the send `callId` from its frame before. Any other held claim is over. */
export function takeHeldSend(lane: AttachedLane, callId?: number): ClaimedSocket | undefined {
  const held = lane.heldSend
  if (!held) return undefined
  lane.heldSend = undefined
  if (held.callId === callId) return held.claimed
  held.claimed.release()
  return undefined
}

/**
 * Run `op` on the lane's claimed socket and release the claim when `op` settles, unless `op` held
 * it for the next frame of its send. A claim that meets its slot mid-publish is retried from
 * timers; a guest cancel meanwhile restarts the call.
 */
export async function withClaim(
  services: SocketOpServices,
  lane: AttachedLane,
  access: number,
  op: (claimed: ClaimedSocket) => Promise<LaneReply> | LaneReply,
  held = takeHeldSend(lane),
): Promise<LaneReply> {
  const first = held ?? services.claim(lane, access)
  const control = lane.activeControl
  const claimed =
    first === CLAIM_CONTENDED
      ? await settleContendedClaim(
          () => services.claim(lane, access),
          () => control === undefined || isOpCancelled(lane, control),
        )
      : first
  if (claimed === CLAIM_CANCELLED) return restartReply(false)
  if ("error" in claimed) return doneReply(claimed.error)
  try {
    return await op(claimed)
  } finally {
    if (lane.heldSend?.claimed !== claimed) claimed.release()
  }
}

/** Wait for the endpoint to change, mapping a timeout, cancel or detach to the op's reply. */
export async function waitForProgress(
  lane: AttachedLane,
  control: ActiveOpControl,
  ep: KernelSocketEndpoint,
  timed: boolean,
  deadline: number,
): Promise<typeof EndpointWake.Changed | ReplySpec> {
  if (isOpCancelled(lane, control)) return restartReply(timed)
  let remaining = 0
  if (timed) {
    remaining = deadline - performance.now()
    if (remaining <= 0) return doneReply(EAGAIN)
  }
  const reason = await waitEndpointChange(lane, control, ep, remaining, timed ? deadline : 0)
  if (reason === EndpointWake.Timeout) return doneReply(EAGAIN)
  if (reason === EndpointWake.Cancelled) return restartReply(timed)
  if (reason === EndpointWake.Detached) return doneReply(ECANCELED)
  return EndpointWake.Changed
}

export function waitEndpointChange(
  lane: AttachedLane,
  control: ActiveOpControl,
  ep: KernelSocketEndpoint,
  timeoutMs: number,
  deadline = 0,
): Promise<EndpointWake> {
  if (lane.detached) return Promise.resolve(OpInterrupt.Detached)
  if (isOpCancelled(lane, control)) return Promise.resolve(OpInterrupt.Cancelled)
  const deferred = Promise.withResolvers<EndpointWake>()
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const finish = (reason: EndpointWake) => {
    if (settled) return
    settled = true
    if (timer !== undefined) clearTimeout(timer)
    control.onCancel = undefined
    unsub()
    deferred.resolve(reason)
  }
  const unsub = ep.onStateChange(() => {
    if (lane.detached) return finish(OpInterrupt.Detached)
    if (isOpCancelled(lane, control)) return finish(OpInterrupt.Cancelled)
    if (deadline > 0 && performance.now() >= deadline) return finish(EndpointWake.Timeout)
    finish(EndpointWake.Changed)
  })
  control.onCancel = () => finish(interruptOf(lane))
  if (timeoutMs > 0) timer = setTimeout(() => finish(EndpointWake.Timeout), timeoutMs)
  if (isOpCancelled(lane, control)) finish(interruptOf(lane))
  return deferred.promise
}
