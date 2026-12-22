import type { PipeRing } from "../../core/filesystem.js"
import { Errno, VfsErrnoError } from "../errno.js"

export interface InstallRing extends PipeRing {
  readonly flagsId?: string
}

/**
 * One ring in an `INSTALL_ENDPOINT` or `INSTALL_PIPE` request payload: process, ring slot, ring
 * incarnation, `RingFlag` bits and the UTF-8 lengths of the pipe and status ids, then both ids.
 */
const RingLayout = Object.freeze({
  PID: 0,
  SLOT: 4,
  INCARNATION: 8,
  FLAGS: 12,
  ID_LENGTH: 16,
  STATUS_LENGTH: 20,
  DESC_LENGTH: 24,
  BYTES: 28,
} as const)

const RingFlag = Object.freeze({
  /** `PipeRing.directoryWake`. */
  DIRECTORY_WAKE: 1,
} as const)

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Encode `rings` as an install request payload, one entry per end in install order. */
export function encodePipeRings(rings: readonly InstallRing[]): Uint8Array {
  const ids = rings.map((ring) => ({
    pipe: encoder.encode(ring.pipeId),
    flags: encoder.encode(ring.flagsId),
    desc: encoder.encode(ring.descriptionId),
  }))
  let length = 0
  for (const id of ids) {
    length += RingLayout.BYTES + id.pipe.byteLength + id.flags.byteLength + id.desc.byteLength
  }
  const payload = new Uint8Array(length)
  const view = new DataView(payload.buffer)
  let offset = 0
  for (let index = 0; index < rings.length; index++) {
    const ring = rings[index]!
    const id = ids[index]!
    view.setUint32(offset + RingLayout.PID, ring.pid, true)
    view.setUint32(offset + RingLayout.SLOT, ring.slot, true)
    view.setUint32(offset + RingLayout.INCARNATION, ring.incarnation, true)
    view.setUint32(
      offset + RingLayout.FLAGS,
      ring.directoryWake ? RingFlag.DIRECTORY_WAKE : 0,
      true,
    )
    view.setUint32(offset + RingLayout.ID_LENGTH, id.pipe.byteLength, true)
    view.setUint32(offset + RingLayout.STATUS_LENGTH, id.flags.byteLength, true)
    view.setUint32(offset + RingLayout.DESC_LENGTH, id.desc.byteLength, true)
    payload.set(id.pipe, offset + RingLayout.BYTES)
    offset += RingLayout.BYTES + id.pipe.byteLength
    payload.set(id.flags, offset)
    offset += id.flags.byteLength
    payload.set(id.desc, offset)
    offset += id.desc.byteLength
  }
  return payload
}

/**
 * Decode the `count` rings an install request names, or none from an empty payload: a lane that
 * installs an end without a ring keeps releasing it itself.
 */
export function decodePipeRings(payload: Uint8Array, count: number): readonly InstallRing[] {
  if (payload.byteLength === 0) return []
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const rings: InstallRing[] = []
  let offset = 0
  for (let index = 0; index < count; index++) {
    if (offset + RingLayout.BYTES > payload.byteLength) throw truncated()
    const idLength = view.getUint32(offset + RingLayout.ID_LENGTH, true)
    const statusLength = view.getUint32(offset + RingLayout.STATUS_LENGTH, true)
    const descLength = view.getUint32(offset + RingLayout.DESC_LENGTH, true)
    const idStart = offset + RingLayout.BYTES
    const flagsStart = idStart + idLength
    const descStart = flagsStart + statusLength
    const end = descStart + descLength
    if (end > payload.byteLength) throw truncated()
    const descriptionId = decodeCellId(payload.subarray(descStart, end))
    rings.push({
      pid: view.getUint32(offset + RingLayout.PID, true),
      slot: view.getUint32(offset + RingLayout.SLOT, true),
      incarnation: view.getUint32(offset + RingLayout.INCARNATION, true),
      directoryWake:
        (view.getUint32(offset + RingLayout.FLAGS, true) & RingFlag.DIRECTORY_WAKE) !== 0,
      pipeId: decoder.decode(payload.subarray(idStart, flagsStart)),
      flagsId: decodeCellId(payload.subarray(flagsStart, descStart)),
      ...(descriptionId !== undefined ? { descriptionId } : {}),
    })
    offset = end
  }
  if (offset !== payload.byteLength) throw truncated()
  return rings
}

/** The longest description cell id an install names, in UTF-8 bytes. */
const MAX_CELL_ID_BYTES = 64

/**
 * A synthetic file's `INSTALL_ENDPOINT` payload: the id its lane published the file's shared
 * cursor under, as UTF-8.
 */
export function encodeCursorId(id: string): Uint8Array {
  return encoder.encode(id)
}

/** The description cell id a device install names, or `undefined` from an empty payload. */
export function decodeCellId(payload: Uint8Array): string | undefined {
  if (payload.byteLength === 0) return undefined
  if (payload.byteLength > MAX_CELL_ID_BYTES) {
    throw new VfsErrnoError(Errno.EINVAL, "Description cell id is too long")
  }
  return decoder.decode(payload)
}

function truncated(): VfsErrnoError {
  return new VfsErrnoError(Errno.EINVAL, "Truncated pipe ring")
}
