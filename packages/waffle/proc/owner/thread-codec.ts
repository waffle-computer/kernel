import {
  BigInt64ArrayConstructor,
  DataViewConstructor,
  dataViewGetBigUint64,
  dataViewGetInt32,
  dataViewGetUint32,
  dataViewSetBigUint64,
  dataViewSetInt32,
  dataViewSetUint32,
  Int32ArrayConstructor,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  typedArraySet,
  typedArraySubarray,
  Uint8ArrayConstructor,
} from "../intrinsics.ts"
import { ProcessErrno, ProcessError } from "../types.js"
import { EIO } from "../../core/control/errno.js"
import { SIGSET_BYTES } from "../../core/control/signal-restart.js"
import {
  type ClaimedSignalInfo,
  type SelfSendCode,
  SiCode,
  decodeClaimQueuedSignalReply,
  encodeClaimQueuedSignalReply,
} from "./timer-codec.ts"

import { CwdRoute } from "../../core/wasi/preview1-flags.ts"

const REQUEST_VERSION = 1
/** Spawn adds the image route after the common scalar. */
const SCALAR_FRAME_BYTES = 6
const SPAWN_BYTES = SCALAR_FRAME_BYTES + 1
const SCALAR_OFFSET = 2
/** `THREAD_KILL` adds the signal and its `si_code` after the selector. */
const SIGNAL_OFFSET = SCALAR_FRAME_BYTES
const CODE_OFFSET = SIGNAL_OFFSET + Int32ArrayConstructor.BYTES_PER_ELEMENT
const KILL_BYTES = CODE_OFFSET + Int32ArrayConstructor.BYTES_PER_ELEMENT
/**
 * `THREAD_SIGNAL_WAIT` adds the 64-bit wait set after its zero scalar. `setBigUint64` keeps its low
 * 64 bits, as `asUintN` would, without a lookup on the guest-reachable `BigInt`.
 */
const WAIT_SET_OFFSET = SCALAR_FRAME_BYTES
const WAIT_BYTES = WAIT_SET_OFFSET + BigInt64ArrayConstructor.BYTES_PER_ELEMENT
/** The pending, exit and wait requests carry no scalar argument: it is always zero. */
const NO_ARGUMENT = 0
/** A `THREAD_SIGNAL_WAIT` reply: the signal number, then the 24-byte claim reply. */
const WAIT_REPLY_SIGNAL = 0
const WAIT_REPLY_INFO = Int32ArrayConstructor.BYTES_PER_ELEMENT

export const ThreadOwnerRequestKind = objectFreeze({
  THREAD_SPAWN: 33,
  THREAD_ID_OF: 36,
  THREAD_KILL: 41,
  THREAD_SIGNAL_PENDING: 42,
  THREAD_EXIT: 43,
  THREAD_SIGNAL_WAIT: 44,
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
      /** Chosen by the Worker, never by the guest. */
      readonly code: SelfSendCode
    }
  | { readonly kind: typeof ThreadOwnerRequestKind.THREAD_SIGNAL_PENDING }
  | { readonly kind: typeof ThreadOwnerRequestKind.THREAD_EXIT }
  | {
      readonly kind: typeof ThreadOwnerRequestKind.THREAD_SIGNAL_WAIT
      /** The `sigtimedwait` set as the guest passed it. The owner keeps its catchable signals. */
      readonly set: bigint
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

/**
 * `thread_kill`: `tgkill` to a local thread in the caller's current thread set. `code` is `SI_USER`
 * for the `SIGPIPE` the main image's own write raises.
 */
export function encodeOwnerThreadKill(
  selector: number,
  signal: number,
  code: SelfSendCode = SiCode.SI_TKILL,
): Uint8Array {
  const frame = encodeScalar(ThreadOwnerRequestKind.THREAD_KILL, selector, KILL_BYTES)
  const view = new DataViewConstructor(typedArrayBuffer(frame), 0, KILL_BYTES)
  dataViewSetInt32(view, SIGNAL_OFFSET, signal | 0, true)
  dataViewSetInt32(view, CODE_OFFSET, code, true)
  return frame
}

/** A secondary's `signal_pending`: the thread's and the process's pending signals it blocks. */
export function encodeOwnerThreadSignalPending(): Uint8Array {
  return encodeScalar(ThreadOwnerRequestKind.THREAD_SIGNAL_PENDING, NO_ARGUMENT)
}

/** `thread_exit`: the calling secondary announces its exit before libc wakes its joiner. */
export function encodeOwnerThreadExit(): Uint8Array {
  return encodeScalar(ThreadOwnerRequestKind.THREAD_EXIT, NO_ARGUMENT)
}

/**
 * A secondary's `sigtimedwait` claim: take the lowest signal of `set` pending on the thread, or
 * else on the process, whatever the masks.
 */
export function encodeOwnerThreadSignalWait(set: bigint): Uint8Array {
  const frame = encodeScalar(ThreadOwnerRequestKind.THREAD_SIGNAL_WAIT, NO_ARGUMENT, WAIT_BYTES)
  const view = new DataViewConstructor(typedArrayBuffer(frame), 0, WAIT_BYTES)
  dataViewSetBigUint64(view, WAIT_SET_OFFSET, set, true)
  return frame
}

/** A signal a `THREAD_SIGNAL_WAIT` took, with the siginfo it was sent with. */
export interface ThreadSignalWaitClaim {
  readonly signal: number
  readonly info: ClaimedSignalInfo
}

export function encodeThreadSignalWaitReply(claim: ThreadSignalWaitClaim): Uint8Array {
  const info = encodeClaimQueuedSignalReply(claim.info)
  const bytes = new Uint8ArrayConstructor(WAIT_REPLY_INFO + typedArrayByteLength(info))
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, WAIT_REPLY_INFO)
  dataViewSetInt32(view, WAIT_REPLY_SIGNAL, claim.signal, true)
  typedArraySet(bytes, info, WAIT_REPLY_INFO)
  return bytes
}

/** The claim in a `THREAD_SIGNAL_WAIT` reply, or none for an empty reply. */
export function decodeThreadSignalWaitReply(bytes: Uint8Array): ThreadSignalWaitClaim | undefined {
  const length = typedArrayByteLength(bytes)
  if (length === 0) return undefined
  if (length < WAIT_REPLY_INFO) throw malformed()
  const view = new DataViewConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes),
    WAIT_REPLY_INFO,
  )
  const signal = dataViewGetInt32(view, WAIT_REPLY_SIGNAL, true)
  return { signal, info: decodeClaimQueuedSignalReply(typedArraySubarray(bytes, WAIT_REPLY_INFO)) }
}

export function isThreadOwnerRequestKind(kind: number): kind is ThreadOwnerRequestKind {
  return (
    kind === ThreadOwnerRequestKind.THREAD_SPAWN ||
    kind === ThreadOwnerRequestKind.THREAD_ID_OF ||
    kind === ThreadOwnerRequestKind.THREAD_KILL ||
    kind === ThreadOwnerRequestKind.THREAD_SIGNAL_PENDING ||
    kind === ThreadOwnerRequestKind.THREAD_EXIT ||
    kind === ThreadOwnerRequestKind.THREAD_SIGNAL_WAIT
  )
}

function frameBytes(kind: ThreadOwnerRequestKind): number {
  if (kind === ThreadOwnerRequestKind.THREAD_SPAWN) return SPAWN_BYTES
  if (kind === ThreadOwnerRequestKind.THREAD_SIGNAL_WAIT) return WAIT_BYTES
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
  if (kind === ThreadOwnerRequestKind.THREAD_KILL) {
    const code = dataViewGetInt32(view, CODE_OFFSET, true)
    if (code !== SiCode.SI_TKILL && code !== SiCode.SI_USER) throw malformed()
    return { kind, selector: value, signal: dataViewGetInt32(view, SIGNAL_OFFSET, true), code }
  }
  if (kind === ThreadOwnerRequestKind.THREAD_SIGNAL_WAIT) {
    if (value !== NO_ARGUMENT) throw malformed()
    return { kind, set: dataViewGetBigUint64(view, WAIT_SET_OFFSET, true) }
  }
  if (
    kind === ThreadOwnerRequestKind.THREAD_SIGNAL_PENDING ||
    kind === ThreadOwnerRequestKind.THREAD_EXIT
  ) {
    if (value !== NO_ARGUMENT) throw malformed()
    return { kind }
  }
  const route = bytes[SCALAR_FRAME_BYTES]
  if (route !== CwdRoute.KERNEL && route !== CwdRoute.PREOPENS) throw malformed()
  return { kind, startArg: value, rooted: route === CwdRoute.KERNEL }
}

/**
 * Encode a 64-bit signal set reply in little-endian wire order: `THREAD_SIGNAL_PENDING`'s pending
 * set, and `SIGNAL_MASK`'s previous mask, which shares the shape.
 */
export function encodeSignalSetReply(set: bigint): Uint8Array {
  const out = new Uint8ArrayConstructor(SIGSET_BYTES)
  dataViewSetBigUint64(new DataViewConstructor(typedArrayBuffer(out)), 0, set, true)
  return out
}

/** Decode `encodeSignalSetReply`'s payload. */
export function decodeSignalSetReply(reply: Uint8Array): bigint {
  if (typedArrayByteLength(reply) < SIGSET_BYTES)
    throw new ProcessError(EIO, "malformed signal set reply")
  const view = new DataViewConstructor(
    typedArrayBuffer(reply),
    typedArrayByteOffset(reply),
    SIGSET_BYTES,
  )
  return dataViewGetBigUint64(view, 0, true)
}
