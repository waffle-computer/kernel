import { stopAdmissionClosed } from "../../../core/control/bootstrap-claim.js"
import { RevocationState, REVOCATION_WORD } from "../../../core/shared-fs-cells.js"
import { readSharedSlot, SlotKind } from "../../../vfs/kernel/slot-table.js"
import { isBootAdmissionOpen } from "../../directory/boot-state.js"
import { ThreadImagePhase, liveImage } from "../threads.js"
import { MAIN_THREAD_ID } from "../../directory/arbiter.js"

import { controlLoad, isOwnerFaulted } from "../../control.js"
import { directoryState, isCollectedProcess } from "../../directory.js"
import { readOutcome } from "../../outcome.js"
import {
  isJobStopped,
  claimedSignalPending,
  SIGNAL_BLOCKED,
  SignalClaim,
  SignalDisposition,
} from "../../signals.js"
import { callerSignalClaim, type TtyCaller } from "../../tty/caller.js"
import type { TtyParkContext } from "../../tty/controller.js"
import { EAGAIN } from "../../../core/control/errno.js"
import {
  encodeTtyDescriptorReply,
  TTY_DESCRIPTOR_ENDPOINT_ID_OFFSET,
  TtyWait,
} from "../../tty/endpoint.js"
import { TtyIoctl, TtyOpenFlag } from "../../tty/table.js"
import { ProcessExitKind, Signal, ProcessErrno, ProcessError } from "../../types.js"
import { readOwnerCallerMembership } from "../groups.js"
import { OwnerRequestKind, type DecodedOwnerRequest } from "../request-codec.js"
import type { OwnerImage } from "../spawn.js"

export type DecodedTtyOwnerRequest = Extract<
  DecodedOwnerRequest,
  {
    readonly kind:
      | typeof OwnerRequestKind.TTY_OPENPT
      | typeof OwnerRequestKind.TTY_OPEN_PEER
      | typeof OwnerRequestKind.TTY_OPEN_SLAVE
      | typeof OwnerRequestKind.TTY_OPEN_CTTY
      | typeof OwnerRequestKind.TTY_READ
      | typeof OwnerRequestKind.TTY_ABANDON_READ
      | typeof OwnerRequestKind.TTY_WRITE
      | typeof OwnerRequestKind.TTY_IOCTL
      | typeof OwnerRequestKind.TTY_CLOSE
      | typeof OwnerRequestKind.TTY_DESCRIBE
      | typeof OwnerRequestKind.TTY_SET_MODE
  }
>

export type GuestTtyDispatchResult =
  | { readonly parked: true }
  | { readonly parked: false; readonly result: number; readonly replyPayload?: Uint8Array }

interface ChildTtySignalFlags {
  readonly sigttinSuppressed?: boolean
  readonly sigttinHandled?: boolean
  readonly sigttouSuppressed?: boolean
  readonly sigttouHandled?: boolean
}

function trackChildTtyOpen(image: OwnerImage, endpointId: number): void {
  const holds = image.forkReservation?.childTtyHolds
  if (!holds) return
  holds.set(endpointId, (holds.get(endpointId) ?? 0) + 1)
}

function trackChildPeerIoctl(
  image: OwnerImage,
  request: number,
  result: number,
  payload: Uint8Array | undefined,
): void {
  if (request !== TtyIoctl.TIOCGPTPEER || result !== 0 || !payload) return
  if (payload.byteLength < TTY_DESCRIPTOR_ENDPOINT_ID_OFFSET + Uint32Array.BYTES_PER_ELEMENT) return
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  trackChildTtyOpen(image, view.getUint32(TTY_DESCRIPTOR_ENDPOINT_ID_OFFSET, true))
}

function trackChildTtyClose(image: OwnerImage, endpointId: number): void {
  const holds = image.forkReservation?.childTtyHolds
  const count = holds?.get(endpointId)
  if (!holds || !count) return
  if (count > 1) holds.set(endpointId, count - 1)
  else holds.delete(endpointId)
}

export function buildOwnerTtyCaller(
  image: OwnerImage,
  isCurrent: boolean,
  childSignals?: ChildTtySignalFlags,
): TtyCaller {
  if (!isCurrent) throw new ProcessError(ProcessErrno.SRCH, "image is no longer current")
  const member = readOwnerCallerMembership(image.handle)
  if (readOutcome(member.row.signals.outcome)) {
    throw new ProcessError(ProcessErrno.SRCH, "process has exited")
  }
  return ttyCaller(image, member, childSignals)
}

function ttyCaller(
  image: OwnerImage,
  member: ReturnType<typeof readOwnerCallerMembership>,
  childSignals?: ChildTtySignalFlags,
): TtyCaller {
  const forkChild = image.forkReservation !== undefined || image.activeChildContext !== undefined
  return {
    imageKey: image.key,
    holder: image.holder,
    pid: image.handle.pid,
    logicalPid: member.logicalPid,
    pgid: member.pgid,
    sid: member.sid,
    uid: image.caller.uid,
    gid: image.caller.gid,
    groups: image.caller.groups,
    ...(forkChild
      ? {
          forkChild: true as const,
          forkChildSigttinSuppressed: childSignals?.sigttinSuppressed === true,
          forkChildSigttinHandled: childSignals?.sigttinHandled === true,
          forkChildSigttouSuppressed: childSignals?.sigttouSuppressed === true,
          forkChildSigttouHandled: childSignals?.sigttouHandled === true,
        }
      : {}),
  }
}

/** Dispatch one owner-serialized guest TTY request for `image`. */
export function serveGuestTtyRequest(
  image: OwnerImage,
  frame: DecodedTtyOwnerRequest,
  isCurrent: boolean,
  parkContext: () => TtyParkContext,
): GuestTtyDispatchResult {
  switch (frame.kind) {
    case OwnerRequestKind.TTY_OPENPT: {
      const desc = image.root.ttys.openPtmx(buildOwnerTtyCaller(image, isCurrent), frame.flags)
      trackChildTtyOpen(image, desc.endpointId)
      return { parked: false, result: 0, replyPayload: encodeTtyDescriptorReply(desc) }
    }
    case OwnerRequestKind.TTY_OPEN_PEER: {
      const flags = image.forkReservation ? frame.flags | TtyOpenFlag.NOCTTY : frame.flags
      const desc = image.root.ttys.openPeerByMaster(
        buildOwnerTtyCaller(image, isCurrent),
        frame.masterEndpointId,
        flags,
      )
      trackChildTtyOpen(image, desc.endpointId)
      return { parked: false, result: 0, replyPayload: encodeTtyDescriptorReply(desc) }
    }
    case OwnerRequestKind.TTY_OPEN_SLAVE: {
      const flags = image.forkReservation ? frame.flags | TtyOpenFlag.NOCTTY : frame.flags
      const desc = image.root.ttys.openSlaveBySlot(
        buildOwnerTtyCaller(image, isCurrent),
        frame.slot,
        frame.generation,
        flags,
      )
      trackChildTtyOpen(image, desc.endpointId)
      return { parked: false, result: 0, replyPayload: encodeTtyDescriptorReply(desc) }
    }
    case OwnerRequestKind.TTY_OPEN_CTTY: {
      const desc = image.root.ttys.openControllingTty(
        buildOwnerTtyCaller(image, isCurrent),
        frame.flags,
      )
      trackChildTtyOpen(image, desc.endpointId)
      return { parked: false, result: 0, replyPayload: encodeTtyDescriptorReply(desc) }
    }
    case OwnerRequestKind.TTY_READ: {
      const op = image.root.ttys.read(
        buildOwnerTtyCaller(image, isCurrent, {
          sigttinSuppressed: frame.sigttinSuppressed,
          sigttinHandled: frame.sigttinHandled,
        }),
        frame.endpointId,
        frame.maxBytes,
        frame.wait === TtyWait.NONBLOCK || frame.wakeRead?.nonblocking === true,
        frame.wait === TtyWait.BLOCK ? parkContext() : undefined,
        false,
        frame.wakeRead,
      )
      if (op.kind === "parked") return { parked: true }
      return { parked: false, result: op.result, replyPayload: op.payload }
    }
    case OwnerRequestKind.TTY_ABANDON_READ:
      image.root.ttys.abandonRead(buildOwnerTtyCaller(image, isCurrent))
      return { parked: false, result: 0 }
    case OwnerRequestKind.TTY_WRITE: {
      const { endpointId, bytes, wait } = frame
      const caller = buildOwnerTtyCaller(image, isCurrent, {
        sigttouSuppressed: frame.sigttouSuppressed,
        sigttouHandled: frame.sigttouHandled,
      })
      if (
        wait === TtyWait.READY &&
        !image.root.ttys.takesWhole(caller, endpointId, bytes.byteLength)
      )
        return { parked: false, result: -EAGAIN }
      const op = image.root.ttys.write(
        caller,
        endpointId,
        bytes,
        wait === TtyWait.NONBLOCK,
        wait === TtyWait.BLOCK ? parkContext() : undefined,
      )
      if (op.kind === "parked") return { parked: true }
      return { parked: false, result: op.result }
    }
    case OwnerRequestKind.TTY_IOCTL: {
      const op = image.root.ttys.ioctl(
        buildOwnerTtyCaller(image, isCurrent, {
          sigttouSuppressed: frame.sigttouSuppressed,
          sigttouHandled: frame.sigttouHandled,
        }),
        frame.endpointId,
        frame.request,
        frame.argInt,
        frame.payload,
        parkContext(),
      )
      if (op.kind === "parked") return { parked: true }
      trackChildPeerIoctl(image, frame.request, op.result, op.payload)
      return { parked: false, result: op.result, replyPayload: op.payload }
    }
    case OwnerRequestKind.TTY_DESCRIBE: {
      const desc = image.root.ttys.describeHeld(
        buildOwnerTtyCaller(image, isCurrent),
        frame.endpointId,
      )
      return { parked: false, result: 0, replyPayload: encodeTtyDescriptorReply(desc) }
    }
    case OwnerRequestKind.TTY_SET_MODE:
      image.root.ttys.setSlaveMode(
        buildOwnerTtyCaller(image, isCurrent),
        frame.slot,
        frame.generation,
        frame.mode,
      )
      return { parked: false, result: 0 }
    case OwnerRequestKind.TTY_CLOSE:
      buildOwnerTtyCaller(image, isCurrent)
      image.root.ttys.closeHold(image.holder, frame.endpointId)
      trackChildTtyClose(image, frame.endpointId)
      return { parked: false, result: 0 }
  }
}

type LiveImageRow = ReturnType<typeof directoryState>

/**
 * For job control the terminal treats every caller but the main image as blocking the signal,
 * whatever mask a secondary set: its background read gets `EIO` and its background write goes
 * through.
 */
export function isTtyCallerSignalIgnoredOrBlocked(
  caller: TtyCaller,
  signal: number,
  resolveRow: (imageKey: number) => LiveImageRow | undefined,
): boolean {
  if (callerSignalClaim(caller) !== SignalClaim.MAIN) return true
  const row = resolveRow(caller.imageKey)
  if (!row) return false
  try {
    const cell = controlLoad(row.signals.signalState, signal)
    return (cell & 3) === SignalDisposition.IGNORE || (cell & SIGNAL_BLOCKED) !== 0
  } catch {
    return false
  }
}

export function isTtyCallerSignalPending(
  caller: TtyCaller,
  resolveRow: (imageKey: number) => LiveImageRow | undefined,
): boolean {
  if (caller.forkChild) return false
  const row = resolveRow(caller.imageKey)
  if (!row) return false
  try {
    return claimedSignalPending(callerSignalClaim(caller), row.signals)
  } catch {
    return false
  }
}

function diagnosticImage(image: OwnerImage): boolean {
  const evidence = image.diagnostic
  const thread = image.root.threads?.image(image.key)
  if (
    !evidence ||
    !thread ||
    !liveImage(image) ||
    !liveImage(thread) ||
    image.hostCommand ||
    image.activeChildContext ||
    image.forkReservation ||
    thread.phase !== ThreadImagePhase.GRANTED ||
    thread.epoch !== image.generation ||
    !isBootAdmissionOpen(image.root)
  )
    return false
  if (thread.tid !== MAIN_THREAD_ID && (!image.claim || stopAdmissionClosed(image.claim)))
    return false
  if (evidence.claimant === undefined) return false
  if (evidence.claimant === null) return thread.tid === MAIN_THREAD_ID
  return Atomics.load(evidence.claimant, 0) === thread.tid
}

function suppressesOutputStop(caller: TtyCaller, row: LiveImageRow): boolean {
  return isTtyCallerSignalIgnoredOrBlocked(caller, Signal.SIGTTOU, () => row)
}

/** Session reconciliation can remove the controlling association before the last request. */
export function preserveBackgroundDenial(
  image: OwnerImage,
  sid: number | undefined,
  pid?: number,
): void {
  if (!image.diagnostic || image.retired || image.deniedSlave !== undefined) return
  try {
    const row = directoryState(image.handle)
    if (readOutcome(row.signals.outcome)?.kind !== ProcessExitKind.EXITED) return
    const member = readOwnerCallerMembership(image.handle)
    if (member.sid !== sid && member.logicalPid !== pid) return
    const caller = ttyCaller(image, member)
    if (!suppressesOutputStop(caller, row))
      image.deniedSlave = image.root.ttys.backgroundSlave(caller)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

export function serveTtyDiagnostic(
  image: OwnerImage,
  frame: Extract<DecodedOwnerRequest, { kind: typeof OwnerRequestKind.TTY_DIAGNOSTIC }>,
): number {
  if (!diagnosticImage(image) || image.deniedSlave === frame.endpointId) return -ProcessErrno.SRCH
  const member = readOwnerCallerMembership(image.handle)
  const row = member.row
  if (
    image.generation <= 0 ||
    controlLoad(row.imageAdmission) !== image.generation ||
    readOutcome(row.signals.outcome)?.kind !== ProcessExitKind.EXITED ||
    isJobStopped(row.signals)
  )
    return -ProcessErrno.SRCH
  const caller = ttyCaller(image, member)
  const evidence = image.diagnostic!
  const slot = readSharedSlot(evidence.slots, 2)
  if (
    !slot ||
    slot.kind !== SlotKind.TTY ||
    slot.endpointId !== frame.endpointId ||
    slot.slotIncarnation !== frame.slotIncarnation ||
    slot.generation !== frame.generation ||
    slot.descId !== frame.descId
  )
    return -ProcessErrno.BADF
  if (
    isOwnerFaulted(evidence.fault) ||
    evidence.revocations.some(
      (cell) => Atomics.load(new Int32Array(cell), REVOCATION_WORD) !== RevocationState.LIVE,
    )
  )
    return -ProcessErrno.CANCELED
  return image.root.ttys.diagnostic(
    caller,
    frame.endpointId,
    frame.bytes,
    suppressesOutputStop(caller, row),
  )
}
