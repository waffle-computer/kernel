import type { DiagnosticDeadline } from "../../../core/control/diagnostic.js"
import type { SharedSlotSnapshot } from "../../../vfs/kernel/slot-table.js"
import { controlLoad, isOwnerFaulted } from "../../control.js"
import {
  typedArrayByteLength,
  atomicsLoad,
  atomicsWait,
  typedArrayLength,
  typedArraySubarray,
} from "../../intrinsics.ts"
import { ownerLaneTurns } from "../client-lane.js"
import { type Reader, Writer } from "../wire-io.js"
import type { WorkerProcessOwner, WorkerProcessTransport } from "../../worker-client.js"
import { directoryState } from "../../directory.js"
import {
  decodeTtyIoFlags,
  TtyOwnerRequestKind,
  TTY_WRITE_MAX_BYTES,
  TTY_FRAME_VERSION,
} from "../../tty/endpoint.js"
import { ProcessError, ProcessErrno } from "../../types.js"

export function diagnosticFrame(slot: SharedSlotSnapshot, bytes: Uint8Array): Uint8Array {
  const writer = new Writer()
  writer.u8(TTY_FRAME_VERSION)
  writer.u8(TtyOwnerRequestKind.TTY_DIAGNOSTIC)
  writer.u32(slot.endpointId)
  writer.u32(slot.slotIncarnation)
  writer.i32(slot.descId)
  writer.i32(slot.generation)
  writer.rawBytes(bytes)
  return writer.finish()
}

/** Only the selected worker's private stderr closure receives this operation. */
export function terminalDiagnostic(
  owner: WorkerProcessOwner,
  transport: WorkerProcessTransport,
  park: Int32Array | undefined,
  deadline: DiagnosticDeadline,
  attached: () => boolean,
) {
  const lane = ownerLaneTurns(owner).lane
  lane.finishing = deadline
  const state = directoryState(transport)
  const wake = park ?? state.wake
  const admitted = () =>
    attached() &&
    !isOwnerFaulted(owner.fault) &&
    controlLoad(state.imageAdmission) === transport.generation
  return (slot: SharedSlotSnapshot, data: Uint8Array) => {
    if (!admitted()) return -ProcessErrno.SRCH
    const bytes = typedArraySubarray(data, 0, TTY_WRITE_MAX_BYTES)
    const id = lane.publish(diagnosticFrame(slot, bytes))
    deadline.submitting(typedArrayLength(bytes))
    for (;;) {
      const seq = atomicsLoad(wake, 0)
      const result = lane.result(id)
      if (result !== undefined) return accepted(result, deadline)
      const left = deadline.remaining()
      if (!left || !admitted()) break
      atomicsWait(wake, 0, seq, left)
    }
    if (lane.cancel(id)) deadline.refused()
    const final = lane.result(id)
    if (final !== undefined) return accepted(final, deadline)
    return deadline.quarantine("diagnostic terminal request did not settle")
  }
}

function accepted(result: number, deadline: DiagnosticDeadline): number {
  if (result < 0) deadline.refused()
  if (!result || result > deadline.uncertain)
    return deadline.quarantine("invalid diagnostic terminal count")
  return result
}

const malformed = () => new ProcessError(ProcessErrno.INVAL, "malformed TTY frame")

export function decodeTtyRequest(
  kind: number,
  reader: Reader,
): import("../request-codec.js").DecodedOwnerRequest | undefined {
  switch (kind) {
    case TtyOwnerRequestKind.TTY_OPENPT: {
      const flags = reader.u32()
      reader.end()
      return { kind: TtyOwnerRequestKind.TTY_OPENPT, flags }
    }
    case TtyOwnerRequestKind.TTY_OPEN_PEER: {
      const masterEndpointId = reader.u32()
      const flags = reader.u32()
      reader.end()
      return { kind: TtyOwnerRequestKind.TTY_OPEN_PEER, masterEndpointId, flags }
    }
    case TtyOwnerRequestKind.TTY_READ: {
      const endpointId = reader.u32()
      const maxBytes = reader.u32()
      const { wait, suppressed, handled, resume, nonblocking, withdrawable } = decodeTtyIoFlags(
        reader.u8(),
        true,
      )
      const sleepId = resume ? reader.u32() : undefined
      const wakeRead = resume || withdrawable ? { sleepId, nonblocking } : undefined
      reader.end()
      return {
        kind: TtyOwnerRequestKind.TTY_READ,
        endpointId,
        maxBytes,
        wait,
        ...(wakeRead && { wakeRead }),
        sigttinSuppressed: suppressed,
        sigttinHandled: handled,
      }
    }
    case TtyOwnerRequestKind.TTY_DIAGNOSTIC: {
      const endpointId = reader.u32()
      const slotIncarnation = reader.u32()
      const descId = reader.i32()
      const generation = reader.i32()
      const bytes = reader.rawBytes()
      reader.end()
      if (
        !endpointId ||
        !slotIncarnation ||
        !descId ||
        !typedArrayByteLength(bytes) ||
        typedArrayByteLength(bytes) > TTY_WRITE_MAX_BYTES
      )
        throw malformed()
      return {
        kind: TtyOwnerRequestKind.TTY_DIAGNOSTIC,
        endpointId,
        slotIncarnation,
        descId,
        generation,
        bytes,
      }
    }
    case TtyOwnerRequestKind.TTY_WRITE: {
      const endpointId = reader.u32()
      const { wait, suppressed, handled } = decodeTtyIoFlags(reader.u8())
      const data = reader.rawBytes()
      reader.end()
      return {
        kind: TtyOwnerRequestKind.TTY_WRITE,
        endpointId,
        wait,
        sigttouSuppressed: suppressed,
        sigttouHandled: handled,
        bytes: data,
      }
    }
    case TtyOwnerRequestKind.TTY_IOCTL: {
      const endpointId = reader.u32()
      const request = reader.u32()
      const argInt = reader.i32()
      const flagsByte = reader.u8()
      if ((flagsByte & ~3) !== 0) throw malformed()
      const payload = reader.rawBytes()
      reader.end()
      return {
        kind: TtyOwnerRequestKind.TTY_IOCTL,
        endpointId,
        request,
        argInt,
        sigttouSuppressed: (flagsByte & 1) !== 0,
        sigttouHandled: (flagsByte & 2) !== 0,
        payload,
      }
    }
    case TtyOwnerRequestKind.TTY_CLOSE:
    case TtyOwnerRequestKind.TTY_DESCRIBE: {
      const endpointId = reader.u32()
      reader.end()
      return { kind, endpointId }
    }
    case TtyOwnerRequestKind.TTY_ABANDON_READ:
      reader.end()
      return { kind: TtyOwnerRequestKind.TTY_ABANDON_READ }
    case TtyOwnerRequestKind.TTY_OPEN_SLAVE: {
      const slot = reader.u32()
      const generation = reader.u32()
      const flags = reader.u32()
      reader.end()
      return { kind: TtyOwnerRequestKind.TTY_OPEN_SLAVE, slot, generation, flags }
    }
    case TtyOwnerRequestKind.TTY_OPEN_CTTY: {
      const flags = reader.u32()
      reader.end()
      return { kind: TtyOwnerRequestKind.TTY_OPEN_CTTY, flags }
    }
    case TtyOwnerRequestKind.TTY_SET_MODE: {
      const slot = reader.u32()
      const generation = reader.u32()
      const mode = reader.u32()
      reader.end()
      return { kind: TtyOwnerRequestKind.TTY_SET_MODE, slot, generation, mode }
    }

    default:
      return undefined
  }
}
