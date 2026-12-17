import {
  bigIntAsUintN,
  DataViewConstructor,
  dataViewGetBigInt64,
  dataViewGetInt32,
  dataViewSetBigInt64,
  dataViewSetInt32,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  Uint8ArrayConstructor,
} from "../../intrinsics.ts"
import { ProcessErrno, ProcessError } from "../../types.ts"
import { RLIMIT_RECORD_BYTES, type ResourceLimit } from "../../../core/control/resource-limits.ts"

const REQUEST_VERSION = 1
const U64_BITS = 64

export const LimitOwnerRequestKind = objectFreeze({
  /** `getrlimit`/`setrlimit` of the caller's process for every resource but `RLIMIT_NOFILE`. */
  PRLIMIT: 45,
} as const)

/** `PRLIMIT` frame flags. */
const PrlimitFlag = objectFreeze({ SET: 1 } as const)

/** `PRLIMIT`: version, kind, resource (i32), flags (i32), then the new `cur` and `max` (u64). */
const PrlimitFrame = objectFreeze({
  RESOURCE: 2,
  FLAGS: 6,
  CUR: 10,
  MAX: 18,
  BYTES: 26,
} as const)
const RECORD_MAX_OFFSET = 8

export interface DecodedLimitOwnerRequest {
  readonly kind: typeof LimitOwnerRequestKind.PRLIMIT
  readonly resource: number
  /** Absent: the call only reads. */
  readonly next?: ResourceLimit
}

const malformed = () => new ProcessError(ProcessErrno.INVAL, "malformed limit owner frame")

function frameView(bytes: Uint8Array): DataView {
  return new DataViewConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes),
    typedArrayByteLength(bytes),
  )
}

export function encodeOwnerPrlimit(resource: number, next?: ResourceLimit): Uint8Array {
  const bytes = new Uint8ArrayConstructor(PrlimitFrame.BYTES)
  const view = frameView(bytes)
  bytes[0] = REQUEST_VERSION
  bytes[1] = LimitOwnerRequestKind.PRLIMIT
  dataViewSetInt32(view, PrlimitFrame.RESOURCE, resource | 0, true)
  dataViewSetInt32(view, PrlimitFrame.FLAGS, next ? PrlimitFlag.SET : 0, true)
  dataViewSetBigInt64(view, PrlimitFrame.CUR, next?.cur ?? 0n, true)
  dataViewSetBigInt64(view, PrlimitFrame.MAX, next?.max ?? 0n, true)
  return bytes
}

export function isLimitOwnerRequestKind(kind: number): boolean {
  return kind === LimitOwnerRequestKind.PRLIMIT
}

export function decodeLimitOwnerRequestFrame(
  bytes: Uint8Array,
  frameLength: number,
): DecodedLimitOwnerRequest {
  if (frameLength !== PrlimitFrame.BYTES) throw malformed()
  const view = new DataViewConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes),
    frameLength,
  )
  const resource = dataViewGetInt32(view, PrlimitFrame.RESOURCE, true)
  const flags = dataViewGetInt32(view, PrlimitFrame.FLAGS, true)
  if ((flags & ~PrlimitFlag.SET) !== 0) throw malformed()
  if ((flags & PrlimitFlag.SET) === 0) return { kind: LimitOwnerRequestKind.PRLIMIT, resource }
  const next = {
    cur: bigIntAsUintN(U64_BITS, dataViewGetBigInt64(view, PrlimitFrame.CUR, true)),
    max: bigIntAsUintN(U64_BITS, dataViewGetBigInt64(view, PrlimitFrame.MAX, true)),
  }
  return { kind: LimitOwnerRequestKind.PRLIMIT, resource, next }
}

/** Decode a `PRLIMIT` reply payload. */
export function decodeLimitReply(bytes: Uint8Array): ResourceLimit {
  if (typedArrayByteLength(bytes) !== RLIMIT_RECORD_BYTES) throw malformed()
  const view = frameView(bytes)
  return {
    cur: bigIntAsUintN(U64_BITS, dataViewGetBigInt64(view, 0, true)),
    max: bigIntAsUintN(U64_BITS, dataViewGetBigInt64(view, RECORD_MAX_OFFSET, true)),
  }
}

/** The reply payload: the limit before the call as a `struct rlimit64`. */
export function encodeLimitReply(limit: ResourceLimit): Uint8Array {
  const bytes = new Uint8ArrayConstructor(RLIMIT_RECORD_BYTES)
  const view = frameView(bytes)
  dataViewSetBigInt64(view, 0, limit.cur, true)
  dataViewSetBigInt64(view, RECORD_MAX_OFFSET, limit.max, true)
  return bytes
}
