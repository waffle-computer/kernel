import {
  DataViewConstructor,
  dataViewGetBigInt64,
  dataViewGetInt32,
  dataViewGetUint32,
  dataViewSetBigInt64,
  dataViewSetInt32,
  dataViewSetUint32,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  Uint8ArrayConstructor,
} from "../intrinsics.ts"
import { ProcessErrno, ProcessError } from "../types.ts"

const REQUEST_VERSION = 1

export const TimerOwnerRequestKind = objectFreeze({
  ITIMER_GET: 25,
  ITIMER_SET: 26,
  TIMER_CREATE: 27,
  TIMER_SETTIME: 28,
  TIMER_GETTIME: 29,
  TIMER_GETOVERRUN: 30,
  TIMER_DELETE: 31,
  CLAIM_QUEUED_SIGNAL: 32,
} as const)

export const ItimerWhich = objectFreeze({
  REAL: 0,
  VIRTUAL: 1,
  PROF: 2,
} as const)

export const TimerClock = objectFreeze({
  REALTIME: 0,
  MONOTONIC: 1,
} as const)

export const TimerNotify = objectFreeze({
  SIGNAL: 0,
  NONE: 1,
  THREAD: 2,
  THREAD_ID: 4,
} as const)

/** Internal `timer_create` notify flag set by libc when `sevp == NULL` (`sival_int = timer_id`). */
export const TIMER_DEFAULT_SIVAL_FLAG = 0x100
/** Internal `CLAIM_QUEUED_SIGNAL` flag set by `sigtimedwait` to claim blocked or default-action queued signals. */
const CLAIM_TIMER_ALLOW_BLOCKED_FLAG = 0x4000_0000
export const TIMER_ABSTIME = 1
export const MAX_HOST_TIMEOUT_MS = 0x7fffffff
export const DELAYTIMER_MAX = 0x7fffffff
export const MAX_POSIX_TIMERS = 64
/** Linux `si_code` values for the deliveries Waffle reports. */
export const SiCode = objectFreeze({
  SI_USER: 0,
  SI_QUEUE: -1,
  SI_TIMER: -2,
  SI_TKILL: -6,
} as const)

export const RAW_TIMESPEC_BYTES = 16
export const RAW_ITIMERVAL_BYTES = 32
export const RAW_ITIMERSPEC_BYTES = 32
/**
 * A claim reply: `ID` is the timer for `SI_TIMER` and the sender otherwise. `UID` holds the
 * sender's uid, or a child's status, the raw siginfo's word at the same offset.
 */
const ClaimReply = objectFreeze({
  CODE: 0,
  ID: 4,
  UID: 8,
  SIVAL_LO: 12,
  SIVAL_HI: 16,
  OVERRUN: 20,
  BYTES: 24,
} as const)

export interface RawItimerval {
  readonly intervalSec: bigint
  readonly intervalUsec: bigint
  readonly valueSec: bigint
  readonly valueUsec: bigint
}

export interface RawItimerspec {
  readonly intervalSec: bigint
  readonly intervalNsec: number
  readonly valueSec: bigint
  readonly valueNsec: number
}

interface ClaimedTimerNotification {
  readonly code: typeof SiCode.SI_TIMER
  readonly timerId: number
  readonly sivalLo: number
  readonly sivalHi: number
  readonly overrun: number
}

/** How a process sends a signal within itself: `thread_kill`, or the `SIGPIPE` of its own write. */
export type SelfSendCode = typeof SiCode.SI_TKILL | typeof SiCode.SI_USER

/**
 * A signal one process sent: a `sigqueue` delivery (`SI_QUEUE`), whose caller chose only the
 * value, a `thread_kill` (`SI_TKILL`), or a `kill` or a write's `SIGPIPE` (`SI_USER`), whose value
 * is 0. The kernel names the sender, all zero for a `kill`.
 */
export interface ClaimedQueuedValue {
  readonly code: typeof SiCode.SI_QUEUE | SelfSendCode
  readonly pid: number
  readonly uid: number
  readonly value: number
}

/** The siginfo the process owner queued for one pending signal. */
export type ClaimedQueuedSignal = ClaimedTimerNotification | ClaimedQueuedValue

/**
 * A child's `SIGCHLD` a secondary takes from its process's cells: its `CLD_*` code, pid and status.
 * Its code is above `SI_USER`, so it never collides with a sent signal's.
 */
export interface ClaimedChildSignal {
  readonly code: number
  readonly pid: number
  readonly status: number
}

/** What a claim returns: a sent signal's siginfo, a timer's, or a child's. */
export type ClaimedSignalInfo = ClaimedQueuedSignal | ClaimedChildSignal

/** Whether a claim reply's code names a child's change rather than a sender or a timer. */
export function isChildClaim(claimed: ClaimedSignalInfo): claimed is ClaimedChildSignal {
  return claimed.code > SiCode.SI_USER
}

export type DecodedTimerOwnerRequest =
  | { readonly kind: typeof TimerOwnerRequestKind.ITIMER_GET; readonly which: number }
  | {
      readonly kind: typeof TimerOwnerRequestKind.ITIMER_SET
      readonly which: number
      readonly value: RawItimerval
    }
  | {
      readonly kind: typeof TimerOwnerRequestKind.TIMER_CREATE
      readonly clockId: number
      readonly notify: number
      readonly signo: number
      readonly sivalLo: number
      readonly sivalHi: number
    }
  | {
      readonly kind: typeof TimerOwnerRequestKind.TIMER_SETTIME
      readonly timerId: number
      readonly flags: number
      readonly value: RawItimerspec
    }
  | { readonly kind: typeof TimerOwnerRequestKind.TIMER_GETTIME; readonly timerId: number }
  | { readonly kind: typeof TimerOwnerRequestKind.TIMER_GETOVERRUN; readonly timerId: number }
  | { readonly kind: typeof TimerOwnerRequestKind.TIMER_DELETE; readonly timerId: number }
  | {
      readonly kind: typeof TimerOwnerRequestKind.CLAIM_QUEUED_SIGNAL
      readonly signo: number
      readonly allowBlocked: boolean
    }

const malformed = () => new ProcessError(ProcessErrno.INVAL, "malformed timer owner frame")

function frameView(size: number, kind: number): { bytes: Uint8Array; view: DataView } {
  const bytes = new Uint8ArrayConstructor(size)
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, size)
  bytes[0] = REQUEST_VERSION
  bytes[1] = kind
  return { bytes, view }
}

function viewOf(bytes: Uint8Array, expected: number): DataView {
  if (typedArrayByteLength(bytes) !== expected) throw malformed()
  return new DataViewConstructor(typedArrayBuffer(bytes), typedArrayByteOffset(bytes), expected)
}

export function encodeOwnerItimerGet(which: number): Uint8Array {
  const { bytes, view } = frameView(6, TimerOwnerRequestKind.ITIMER_GET)
  dataViewSetInt32(view, 2, which | 0, true)
  return bytes
}

export function encodeOwnerItimerSet(which: number, value: RawItimerval): Uint8Array {
  const { bytes, view } = frameView(38, TimerOwnerRequestKind.ITIMER_SET)
  dataViewSetInt32(view, 2, which | 0, true)
  dataViewSetBigInt64(view, 6, value.intervalSec, true)
  dataViewSetBigInt64(view, 14, value.intervalUsec, true)
  dataViewSetBigInt64(view, 22, value.valueSec, true)
  dataViewSetBigInt64(view, 30, value.valueUsec, true)
  return bytes
}

export function encodeOwnerTimerCreate(
  clockId: number,
  notify: number,
  signo: number,
  sivalLo: number,
  sivalHi: number,
): Uint8Array {
  const { bytes, view } = frameView(22, TimerOwnerRequestKind.TIMER_CREATE)
  dataViewSetInt32(view, 2, clockId | 0, true)
  dataViewSetInt32(view, 6, notify | 0, true)
  dataViewSetInt32(view, 10, signo | 0, true)
  dataViewSetUint32(view, 14, sivalLo >>> 0, true)
  dataViewSetUint32(view, 18, sivalHi >>> 0, true)
  return bytes
}

export function encodeOwnerTimerSettime(
  timerId: number,
  flags: number,
  value: RawItimerspec,
): Uint8Array {
  const { bytes, view } = frameView(34, TimerOwnerRequestKind.TIMER_SETTIME)
  dataViewSetInt32(view, 2, timerId | 0, true)
  dataViewSetInt32(view, 6, flags | 0, true)
  dataViewSetBigInt64(view, 10, value.intervalSec, true)
  dataViewSetInt32(view, 18, value.intervalNsec | 0, true)
  dataViewSetBigInt64(view, 22, value.valueSec, true)
  dataViewSetInt32(view, 30, value.valueNsec | 0, true)
  return bytes
}

export function encodeOwnerTimerGettime(timerId: number): Uint8Array {
  const { bytes, view } = frameView(6, TimerOwnerRequestKind.TIMER_GETTIME)
  dataViewSetInt32(view, 2, timerId | 0, true)
  return bytes
}

export function encodeOwnerTimerGetoverrun(timerId: number): Uint8Array {
  const { bytes, view } = frameView(6, TimerOwnerRequestKind.TIMER_GETOVERRUN)
  dataViewSetInt32(view, 2, timerId | 0, true)
  return bytes
}

export function encodeOwnerTimerDelete(timerId: number): Uint8Array {
  const { bytes, view } = frameView(6, TimerOwnerRequestKind.TIMER_DELETE)
  dataViewSetInt32(view, 2, timerId | 0, true)
  return bytes
}

export function encodeOwnerClaimQueuedSignal(signo: number, allowBlocked = false): Uint8Array {
  const { bytes, view } = frameView(6, TimerOwnerRequestKind.CLAIM_QUEUED_SIGNAL)
  const encoded = signo | 0 | (allowBlocked ? CLAIM_TIMER_ALLOW_BLOCKED_FLAG : 0)
  dataViewSetInt32(view, 2, encoded, true)
  return bytes
}

export function isTimerOwnerRequestKind(kind: number): boolean {
  return (
    kind >= TimerOwnerRequestKind.ITIMER_GET && kind <= TimerOwnerRequestKind.CLAIM_QUEUED_SIGNAL
  )
}

export function decodeTimerOwnerRequestFrame(
  kind: number,
  bytes: Uint8Array,
  frameLength: number,
): DecodedTimerOwnerRequest {
  const view = new DataViewConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes),
    frameLength,
  )
  switch (kind) {
    case TimerOwnerRequestKind.ITIMER_GET:
      if (frameLength !== 6) throw malformed()
      return { kind, which: dataViewGetInt32(view, 2, true) }
    case TimerOwnerRequestKind.ITIMER_SET:
      if (frameLength !== 38) throw malformed()
      return {
        kind,
        which: dataViewGetInt32(view, 2, true),
        value: {
          intervalSec: dataViewGetBigInt64(view, 6, true),
          intervalUsec: dataViewGetBigInt64(view, 14, true),
          valueSec: dataViewGetBigInt64(view, 22, true),
          valueUsec: dataViewGetBigInt64(view, 30, true),
        },
      }
    case TimerOwnerRequestKind.TIMER_CREATE:
      if (frameLength !== 22) throw malformed()
      return {
        kind,
        clockId: dataViewGetInt32(view, 2, true),
        notify: dataViewGetInt32(view, 6, true),
        signo: dataViewGetInt32(view, 10, true),
        sivalLo: dataViewGetUint32(view, 14, true),
        sivalHi: dataViewGetUint32(view, 18, true),
      }
    case TimerOwnerRequestKind.TIMER_SETTIME:
      if (frameLength !== 34) throw malformed()
      return {
        kind,
        timerId: dataViewGetInt32(view, 2, true),
        flags: dataViewGetInt32(view, 6, true),
        value: {
          intervalSec: dataViewGetBigInt64(view, 10, true),
          intervalNsec: dataViewGetInt32(view, 18, true),
          valueSec: dataViewGetBigInt64(view, 22, true),
          valueNsec: dataViewGetInt32(view, 30, true),
        },
      }
    case TimerOwnerRequestKind.TIMER_GETTIME:
    case TimerOwnerRequestKind.TIMER_GETOVERRUN:
    case TimerOwnerRequestKind.TIMER_DELETE:
      if (frameLength !== 6) throw malformed()
      return { kind, timerId: dataViewGetInt32(view, 2, true) }
    case TimerOwnerRequestKind.CLAIM_QUEUED_SIGNAL: {
      if (frameLength !== 6) throw malformed()
      const raw = dataViewGetInt32(view, 2, true)
      return {
        kind,
        signo: raw & ~CLAIM_TIMER_ALLOW_BLOCKED_FLAG,
        allowBlocked: (raw & CLAIM_TIMER_ALLOW_BLOCKED_FLAG) !== 0,
      }
    }
    default:
      throw malformed()
  }
}

export function encodeItimervalReply(val: RawItimerval): Uint8Array {
  const bytes = new Uint8ArrayConstructor(RAW_ITIMERVAL_BYTES)
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, RAW_ITIMERVAL_BYTES)
  dataViewSetBigInt64(view, 0, val.intervalSec, true)
  dataViewSetBigInt64(view, 8, val.intervalUsec, true)
  dataViewSetBigInt64(view, 16, val.valueSec, true)
  dataViewSetBigInt64(view, 24, val.valueUsec, true)
  return bytes
}

export function decodeItimervalReply(bytes: Uint8Array): RawItimerval {
  const view = viewOf(bytes, RAW_ITIMERVAL_BYTES)
  return {
    intervalSec: dataViewGetBigInt64(view, 0, true),
    intervalUsec: dataViewGetBigInt64(view, 8, true),
    valueSec: dataViewGetBigInt64(view, 16, true),
    valueUsec: dataViewGetBigInt64(view, 24, true),
  }
}

export function encodeItimerspecReply(val: RawItimerspec): Uint8Array {
  const bytes = new Uint8ArrayConstructor(RAW_ITIMERSPEC_BYTES)
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, RAW_ITIMERSPEC_BYTES)
  dataViewSetBigInt64(view, 0, val.intervalSec, true)
  dataViewSetInt32(view, 8, val.intervalNsec | 0, true)
  dataViewSetInt32(view, 12, 0, true)
  dataViewSetBigInt64(view, 16, val.valueSec, true)
  dataViewSetInt32(view, 24, val.valueNsec | 0, true)
  dataViewSetInt32(view, 28, 0, true)
  return bytes
}

export function decodeItimerspecReply(bytes: Uint8Array): RawItimerspec {
  const view = viewOf(bytes, RAW_ITIMERSPEC_BYTES)
  return {
    intervalSec: dataViewGetBigInt64(view, 0, true),
    intervalNsec: dataViewGetInt32(view, 8, true),
    valueSec: dataViewGetBigInt64(view, 16, true),
    valueNsec: dataViewGetInt32(view, 24, true),
  }
}

export function encodeClaimQueuedSignalReply(claimed: ClaimedSignalInfo): Uint8Array {
  const bytes = new Uint8ArrayConstructor(ClaimReply.BYTES)
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, ClaimReply.BYTES)
  dataViewSetInt32(view, ClaimReply.CODE, claimed.code, true)
  if (isChildClaim(claimed)) {
    dataViewSetInt32(view, ClaimReply.ID, claimed.pid | 0, true)
    dataViewSetInt32(view, ClaimReply.UID, claimed.status | 0, true)
    return bytes
  }
  if (claimed.code !== SiCode.SI_TIMER) {
    dataViewSetInt32(view, ClaimReply.ID, claimed.pid | 0, true)
    dataViewSetUint32(view, ClaimReply.UID, claimed.uid >>> 0, true)
    dataViewSetInt32(view, ClaimReply.SIVAL_LO, claimed.value | 0, true)
    return bytes
  }
  dataViewSetInt32(view, ClaimReply.ID, claimed.timerId | 0, true)
  dataViewSetUint32(view, ClaimReply.SIVAL_LO, claimed.sivalLo >>> 0, true)
  dataViewSetUint32(view, ClaimReply.SIVAL_HI, claimed.sivalHi >>> 0, true)
  dataViewSetInt32(view, ClaimReply.OVERRUN, claimed.overrun | 0, true)
  return bytes
}

export function decodeClaimQueuedSignalReply(bytes: Uint8Array): ClaimedSignalInfo {
  const view = viewOf(bytes, ClaimReply.BYTES)
  const code = dataViewGetInt32(view, ClaimReply.CODE, true)
  if (code > SiCode.SI_USER) {
    return {
      code,
      pid: dataViewGetInt32(view, ClaimReply.ID, true),
      status: dataViewGetInt32(view, ClaimReply.UID, true),
    }
  }
  if (code === SiCode.SI_USER || code === SiCode.SI_QUEUE || code === SiCode.SI_TKILL) {
    return {
      code,
      pid: dataViewGetInt32(view, ClaimReply.ID, true),
      uid: dataViewGetUint32(view, ClaimReply.UID, true),
      value: dataViewGetInt32(view, ClaimReply.SIVAL_LO, true),
    }
  }
  if (code !== SiCode.SI_TIMER) throw malformed()
  return {
    code,
    timerId: dataViewGetInt32(view, ClaimReply.ID, true),
    sivalLo: dataViewGetUint32(view, ClaimReply.SIVAL_LO, true),
    sivalHi: dataViewGetUint32(view, ClaimReply.SIVAL_HI, true),
    overrun: dataViewGetInt32(view, ClaimReply.OVERRUN, true),
  }
}
