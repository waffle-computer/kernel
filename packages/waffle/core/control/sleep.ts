import {
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  objectFreeze,
} from "../../proc/intrinsics/core.ts"
import { sharedArrayBufferByteLength } from "../../proc/intrinsics/host.ts"

/** Only participating runtime_proc imports may return this to the libc retry loop. */
export const SLEEP_YIELD_RC = -2048
export const SLEEP_CONTROL_BYTES = 16
export const SleepWaitKind = objectFreeze({ READ: "read", POLL: "poll" } as const)
export interface SleepEndpoint {
  readonly endpointId: number
  readonly generation: number
}
export type SleepWait =
  | (SleepEndpoint & { readonly kind: typeof SleepWaitKind.READ; readonly maxBytes: number })
  | {
      readonly kind: typeof SleepWaitKind.POLL
      readonly endpoints: readonly SleepEndpoint[]
      readonly previousMask?: bigint
    }

export interface SleepJoinKey {
  readonly sourceImageKey: number
  readonly pid: number
  readonly generation: number
  readonly attemptId: number
}

export interface WakeIdentity {
  readonly sleepId: number
  /** Strictly increasing for the entire filesystem context incarnation. */
  readonly wakeEpoch: number
}

const REQUEST = 0
const WAIT_STATE = 1
const SINCE_OFFSET = 8
const NO_REQUEST = 0
const NOT_WAITING = 0
const ELIGIBLE = 1

/** One writer for the wait advertisement. The page targets a wait by token. */
export class SleepControl {
  private readonly words: Int32Array
  private readonly since: BigInt64Array

  constructor(buffer: SharedArrayBuffer) {
    if (sharedArrayBufferByteLength(buffer) !== SLEEP_CONTROL_BYTES)
      throw new TypeError("Invalid sleep control")
    this.words = new Int32ArrayConstructor(buffer, 0, 2)
    this.since = new BigInt64ArrayConstructor(buffer, SINCE_OFFSET, 1)
  }

  advertise(sinceMs: bigint): void {
    atomicsStore(this.since, 0, sinceMs)
    atomicsStore(this.words, WAIT_STATE, ELIGIBLE)
  }

  disarm(): void {
    atomicsStore(this.words, WAIT_STATE, NOT_WAITING)
  }

  waitingSince(): bigint | undefined {
    if (atomicsLoad(this.words, WAIT_STATE) !== ELIGIBLE) return
    return atomicsLoad(this.since, 0)
  }

  request(token: number): boolean {
    if ((token | 0) !== token || token === NO_REQUEST) throw new RangeError("Invalid sleep token")
    if (this.waitingSince() === undefined) return false
    return atomicsCompareExchange(this.words, REQUEST, NO_REQUEST, token) === NO_REQUEST
  }

  requested(): number {
    return atomicsLoad(this.words, REQUEST)
  }

  clear(token: number): boolean {
    if (token === NO_REQUEST) return false
    return atomicsCompareExchange(this.words, REQUEST, token, NO_REQUEST) === token
  }
}

export const WasmSleepImport = objectFreeze({
  READ: "sleep_read",
  PPOLL: "sleep_ppoll",
  RESERVE: "sleep_reserve",
  RESUME: "sleep_resume",
} as const)
export const PREPARE_SLEEP_EXPORT = "__wafflify_prepare_sleep"

export interface SleepHooks {
  readonly control: SleepControl
  readonly idleSleepTimeoutMs: number
  eligible(): boolean
  advertise(): void
  yield(wait: SleepWait, token: number): void
  retry(): { readonly wait: SleepWait; readonly refused: boolean; readonly sleepId?: number } | undefined
}
