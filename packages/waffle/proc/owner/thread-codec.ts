import {
  DataViewConstructor,
  dataViewGetInt32,
  dataViewGetUint32,
  dataViewSetInt32,
  dataViewSetUint32,
  Int32ArrayConstructor,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteOffset,
  Uint8ArrayConstructor,
} from "../intrinsics.ts"
import { ProcessErrno, ProcessError } from "../types.js"

import { CwdRoute } from "../../core/wasi/preview1-flags.ts"

const REQUEST_VERSION = 1
/** Spawn adds the image route after the common scalar. */
const SCALAR_FRAME_BYTES = 6
const SPAWN_BYTES = SCALAR_FRAME_BYTES + 1
const SCALAR_OFFSET = 2
/** `THREAD_KILL` adds the signal after the selector. */
const SIGNAL_OFFSET = SCALAR_FRAME_BYTES
const KILL_BYTES = SIGNAL_OFFSET + Int32ArrayConstructor.BYTES_PER_ELEMENT
/** The claim and pending requests carry no argument: their scalar is always zero. */
const NO_ARGUMENT = 0

export const ThreadOwnerRequestKind = objectFreeze({
  THREAD_SPAWN: 33,
  THREAD_ID_OF: 36,
  THREAD_KILL: 40,
  THREAD_SIGNAL_CLAIM: 41,
  THREAD_SIGNAL_PENDING: 42,
} as const)

export type DecodedThreadOwnerRequest =
  | {
      readonly kind: typeof ThreadOwnerRequestKind.THREAD_SPAWN
      /** The guest's `wasi_thread_start` argument, passed through unread. */
      readonly startArg: number
      readonly rooted: boolean
    }
  | {
      readonly kind: typeof ThreadOwnerRequestKind.THREAD_ID_OF
      /** The guest's local thread selector as an unsigned word. The owner range-checks it. */
      readonly selector: number
    }
  | {
      readonly kind: typeof ThreadOwnerRequestKind.THREAD_KILL
      /** The guest's local thread selector as an unsigned word. The owner range-checks it. */
      readonly selector: number
      /** The guest's signal number as a signed word. The owner checks it. */
      readonly signal: number
    }
  | {
      readonly kind:
        | typeof ThreadOwnerRequestKind.THREAD_SIGNAL_CLAIM
        | typeof ThreadOwnerRequestKind.THREAD_SIGNAL_PENDING
    }

type ThreadOwnerRequestKind = (typeof ThreadOwnerRequestKind)[keyof typeof ThreadOwnerRequestKind]

const malformed = () => new ProcessError(ProcessErrno.INVAL, "malformed thread owner frame")

function encodeScalar(
  kind: ThreadOwnerRequestKind,
  value: number,
  length = SCALAR_FRAME_BYTES,
): Uint8Array {
  const bytes = new Uint8ArrayConstructor(length)
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, length)
  bytes[0] = REQUEST_VERSION
  bytes[1] = kind
  dataViewSetUint32(view, SCALAR_OFFSET, value >>> 0, true)
  return bytes
}

/** `thread-spawn` from a threaded image: reserve a thread id and launch an image for it. */
export function encodeOwnerThreadSpawn(startArg: number, rooted: boolean): Uint8Array {
  const frame = encodeScalar(ThreadOwnerRequestKind.THREAD_SPAWN, startArg, SPAWN_BYTES)
  frame[SCALAR_FRAME_BYTES] = rooted ? CwdRoute.KERNEL : CwdRoute.PREOPENS
  return frame
}

/** `thread_id_of`: the public task ID of a local thread in the caller's current thread set. */
export function encodeOwnerThreadIdOf(selector: number): Uint8Array {
  return encodeScalar(ThreadOwnerRequestKind.THREAD_ID_OF, selector)
}

/** `thread_kill`: `tgkill` to a local thread in the caller's current thread set. */
export function encodeOwnerThreadKill(selector: number, signal: number): Uint8Array {
  const frame = encodeScalar(ThreadOwnerRequestKind.THREAD_KILL, selector, KILL_BYTES)
  const view = new DataViewConstructor(typedArrayBuffer(frame), 0, KILL_BYTES)
  dataViewSetInt32(view, SIGNAL_OFFSET, signal | 0, true)
  return frame
}

/** A secondary's `claim_signal`: take the lowest caught signal pending on the thread. */
export function encodeOwnerThreadSignalClaim(): Uint8Array {
  return encodeScalar(ThreadOwnerRequestKind.THREAD_SIGNAL_CLAIM, NO_ARGUMENT)
}

/** A secondary's `signal_pending`: the thread's and the process's pending signals it blocks. */
export function encodeOwnerThreadSignalPending(): Uint8Array {
  return encodeScalar(ThreadOwnerRequestKind.THREAD_SIGNAL_PENDING, NO_ARGUMENT)
}

export function isThreadOwnerRequestKind(kind: number): kind is ThreadOwnerRequestKind {
  return (
    kind === ThreadOwnerRequestKind.THREAD_SPAWN ||
    kind === ThreadOwnerRequestKind.THREAD_ID_OF ||
    kind === ThreadOwnerRequestKind.THREAD_KILL ||
    kind === ThreadOwnerRequestKind.THREAD_SIGNAL_CLAIM ||
    kind === ThreadOwnerRequestKind.THREAD_SIGNAL_PENDING
  )
}

function frameBytes(kind: ThreadOwnerRequestKind): number {
  if (kind === ThreadOwnerRequestKind.THREAD_SPAWN) return SPAWN_BYTES
  return kind === ThreadOwnerRequestKind.THREAD_KILL ? KILL_BYTES : SCALAR_FRAME_BYTES
}

/** Decode a frame whose version byte the caller checked and whose kind is a thread kind. */
export function decodeThreadOwnerRequestFrame(
  kind: ThreadOwnerRequestKind,
  bytes: Uint8Array,
  frameLength: number,
): DecodedThreadOwnerRequest {
  if (frameLength !== frameBytes(kind)) throw malformed()
  const view = new DataViewConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes),
    frameLength,
  )
  const value = dataViewGetUint32(view, SCALAR_OFFSET, true)
  if (kind === ThreadOwnerRequestKind.THREAD_ID_OF) return { kind, selector: value }
  if (kind === ThreadOwnerRequestKind.THREAD_KILL)
    return { kind, selector: value, signal: dataViewGetInt32(view, SIGNAL_OFFSET, true) }
  if (
    kind === ThreadOwnerRequestKind.THREAD_SIGNAL_CLAIM ||
    kind === ThreadOwnerRequestKind.THREAD_SIGNAL_PENDING
  ) {
    if (value !== NO_ARGUMENT) throw malformed()
    return { kind }
  }
  const route = bytes[SCALAR_FRAME_BYTES]
  if (route !== CwdRoute.KERNEL && route !== CwdRoute.PREOPENS) throw malformed()
  return { kind, startArg: value, rooted: route === CwdRoute.KERNEL }
}
