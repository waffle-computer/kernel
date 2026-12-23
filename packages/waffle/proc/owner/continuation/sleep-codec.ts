import {
  SleepWaitKind,
  type SleepJoinKey,
  type SleepWait,
  type SleepEndpoint,
} from "../../../core/control/sleep.ts"
import {
  dataViewSetFloat64,
  dataViewSetUint32,
  objectFreeze,
  numberIsSafeInteger,
} from "../../intrinsics.ts"
import { ProcessErrno, ProcessError } from "../../types.ts"
import { OWNER_MAX_REQUEST_ID } from "../lane.ts"
import { Reader, Writer } from "../wire-io.ts"

export const SleepOwnerRequestKind = objectFreeze({
  SLEEP_RESERVE: 48,
  SLEEP_FINISH: 49,
} as const)
export type DecodedSleepOwnerRequest =
  | { readonly kind: typeof SleepOwnerRequestKind.SLEEP_RESERVE; readonly wait: SleepWait }
  | {
      readonly kind: typeof SleepOwnerRequestKind.SLEEP_FINISH
      readonly attemptId: number
      readonly errno: number
      /** What the image's thread has used. The image that wakes goes on from it. */
      readonly threadCpuMicros: number
    }

const VERSION = 1
const WAIT = objectFreeze({ READ: 1, POLL: 2, MASKED_POLL: 3 } as const)
const ENDPOINT_BYTES = 8
const ATTEMPT_OFFSET = 2
const ERROR_OFFSET = ATTEMPT_OFFSET + 4
const THREAD_CPU_OFFSET = ERROR_OFFSET + 4
const FINISH_BYTES = THREAD_CPU_OFFSET + 8

export function isSleepOwnerRequestKind(kind: number): kind is DecodedSleepOwnerRequest["kind"] {
  return kind === SleepOwnerRequestKind.SLEEP_RESERVE || kind === SleepOwnerRequestKind.SLEEP_FINISH
}

function malformed(): never {
  throw new ProcessError(ProcessErrno.INVAL, "malformed sleep request")
}

function positive(value: number): number {
  if (!numberIsSafeInteger(value) || value <= 0) malformed()
  return value
}

function attempt(value: number): number {
  if (value >= OWNER_MAX_REQUEST_ID) malformed()
  return positive(value)
}

function writeEndpoint(out: Writer, endpoint: SleepEndpoint): void {
  out.u32(endpoint.endpointId)
  out.u32(endpoint.generation)
}

export function encodeSleepReserve(wait: SleepWait): Uint8Array {
  const out = new Writer()
  out.u8(VERSION)
  out.u8(SleepOwnerRequestKind.SLEEP_RESERVE)
  if (wait.kind === SleepWaitKind.READ) {
    out.u8(WAIT.READ)
    writeEndpoint(out, wait)
    out.u32(wait.maxBytes)
    return out.finish()
  }
  out.u8(wait.previousMask === undefined ? WAIT.POLL : WAIT.MASKED_POLL)
  if (wait.previousMask !== undefined) out.u64(wait.previousMask)
  out.u32(wait.endpoints.length)
  for (let i = 0; i < wait.endpoints.length; i++) writeEndpoint(out, wait.endpoints[i]!)
  return out.finish()
}

/** After unwind, publish directly from the request lane's preallocated scratch. */
export function writeSleepFinish(
  scratch: Uint8Array,
  view: DataView,
  attemptId: number,
  errno: number,
  threadCpuMicros: number,
): number {
  scratch[0] = VERSION
  scratch[1] = SleepOwnerRequestKind.SLEEP_FINISH
  dataViewSetUint32(view, ATTEMPT_OFFSET, attempt(attemptId), true)
  dataViewSetUint32(view, ERROR_OFFSET, errno, true)
  dataViewSetFloat64(view, THREAD_CPU_OFFSET, threadCpuMicros, true)
  return FINISH_BYTES
}

function endpoint(reader: Reader): SleepEndpoint {
  return { endpointId: positive(reader.u32()), generation: positive(reader.u32()) }
}

function readWait(reader: Reader): SleepWait {
  const kind = reader.u8()
  if (kind === WAIT.READ)
    return { kind: SleepWaitKind.READ, ...endpoint(reader), maxBytes: positive(reader.u32()) }
  if (kind !== WAIT.POLL && kind !== WAIT.MASKED_POLL) malformed()
  const previousMask = kind === WAIT.MASKED_POLL ? reader.u64() : undefined
  const count = positive(reader.count(ENDPOINT_BYTES))
  const endpoints = Array.from({ length: count }, () => endpoint(reader))
  return { kind: SleepWaitKind.POLL, endpoints, previousMask }
}

export function decodeSleepOwnerRequestFrame(
  bytes: Uint8Array,
  length?: number,
): DecodedSleepOwnerRequest {
  const reader = new Reader(bytes, length)
  if (reader.u8() !== VERSION) malformed()
  const kind = reader.u8()
  if (!isSleepOwnerRequestKind(kind)) malformed()
  const request: DecodedSleepOwnerRequest =
    kind === SleepOwnerRequestKind.SLEEP_RESERVE
      ? { kind, wait: readWait(reader) }
      : {
          kind,
          attemptId: attempt(reader.u32()),
          errno: reader.i32(),
          threadCpuMicros: reader.f64(),
        }
  reader.end()
  return request
}

export function encodeSleepJoinKey(key: SleepJoinKey): Uint8Array {
  const out = new Writer()
  out.f64(key.sourceImageKey)
  out.u32(key.pid)
  out.u32(key.generation)
  out.u32(key.attemptId)
  return out.finish()
}

export function decodeSleepJoinKey(bytes: Uint8Array): SleepJoinKey {
  const reader = new Reader(bytes)
  const key = {
    sourceImageKey: positive(reader.f64()),
    pid: positive(reader.u32()),
    generation: positive(reader.u32()),
    attemptId: attempt(reader.u32()),
  }
  reader.end()
  return key
}
