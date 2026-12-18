import {
  atomicsLoad,
  atomicsStore,
  atomicsWait,
  numberIsInteger,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  typedArrayLength,
  typedArrayBuffer,
  workerWrites,
} from "../proc/intrinsics/core.js"
import {
  isSharedArrayBuffer,
  wasmMemoryBuffer,
  sharedArrayBufferByteLength,
} from "../proc/intrinsics/host.js"
import {
  MAX_WAIT_GENERATION,
  NO_WAIT_GENERATION,
  nextWaitGeneration,
  WAIT32_BYTES,
  WAIT64_BYTES,
  WAIT_REGISTRATION_WORDS,
  WaitCell,
  type WaitRegistration,
} from "../core/control/park-lane.ts"
import { hostWaitMs } from "../core/control/wait-timeout.ts"

/** `memory.atomic.wait` results the rewritten wait wrappers return, and the trap sentinel. */
const WaitResult = {
  OK: 0,
  NOT_EQUAL: 1,
  TIMED_OUT: 2,
  TRAP: -1,
} as const
const TRAP = WaitResult.TRAP
interface CapturedWaitRegistration extends WaitRegistration {
  readonly buffer: SharedArrayBuffer
}
/** How the image around a supervised wait takes part in stops. */
export interface WaitLifecycle {
  /**
   * Bound for every image of a threaded process that takes signals: the main image, for the
   * process's, and each shared secondary, for those sent to it. Own-memory members bind none.
   */
  readonly signals?:
    | {
        readonly park: Int32Array
        readonly dispatcher: {
          shouldInterruptWait(park: Int32Array): boolean
          dispatchAfterWait(park: Int32Array): void
        }
      }
    | undefined
  /**
   * The registration is published. Returns whether the wait may sleep: false when a stop raced
   * the entry, and the wait then returns as a spurious wake.
   */
  registered(registration: CapturedWaitRegistration): boolean
  /** The registration is cleared again, on every way out of the wait. */
  cleared(generation: number): void
  /**
   * The wait is about to return to the guest. Parks while the image is stopped and reports
   * whether it did: the wait then returns as a spurious wake.
   */
  resumed(): boolean
}

/** A wait outside any stop protocol: it always sleeps and never parks. */
const UNSUPERVISED: WaitLifecycle = {
  registered: () => true,
  cleared() {},
  resumed: () => false,
}

/**
 * Internal imports. Bind once per guest, before instantiation, including its start section.
 * Each wait issues the next registration generation; `lastGeneration` is the one the counter
 * continues from, `NO_WAIT_GENERATION` for a new image.
 */
export function createSupervisedWaitImports(
  memory: WebAssembly.Memory,
  cells: Int32Array,
  terminal: () => number,
  lifecycle: WaitLifecycle = UNSUPERVISED,
  lastGeneration: number = NO_WAIT_GENERATION,
) {
  if (!isSharedArrayBuffer(wasmMemoryBuffer(memory)))
    throw new TypeError("supervised waits require shared guest memory")
  if (typedArrayLength(cells) !== WAIT_REGISTRATION_WORDS)
    throw new RangeError("invalid wait registration length")
  if (!isSharedArrayBuffer(typedArrayBuffer(cells)))
    throw new TypeError("wait registration requires private shared backing")
  if (typedArrayBuffer(cells) === wasmMemoryBuffer(memory))
    throw new TypeError("wait registration must not be guest-writable")
  if (
    !numberIsInteger(lastGeneration) ||
    lastGeneration < 0 ||
    lastGeneration > MAX_WAIT_GENERATION
  )
    throw new RangeError("invalid wait generation")
  const signals = lifecycle.signals
  let generation = lastGeneration

  function wait(
    address: number,
    expected: number | bigint,
    timeout: bigint,
    offset: number,
  ): number {
    const buffer = wasmMemoryBuffer(memory)
    if (!isSharedArrayBuffer(buffer)) return TRAP
    const width = typeof expected === "bigint" ? WAIT64_BYTES : WAIT32_BYTES
    const effective = (address >>> 0) + (offset >>> 0)
    if (effective % width !== 0 || effective + width > sharedArrayBufferByteLength(buffer))
      return TRAP
    // A wait whose value already changed never sleeps: no waker needs its registration, and the
    // image goes on running.
    if (load(buffer, effective, expected) !== expected) {
      const writer = workerWrites
      return leaveWait(WaitResult.NOT_EQUAL, writer?.park() ? writer : undefined)
    }
    const current = (generation = nextWaitGeneration(generation))
    atomicsStore(cells, WaitCell.Address, effective)
    atomicsStore(cells, WaitCell.Width, width)
    atomicsStore(cells, WaitCell.Generation, current)
    let result: number
    const writer = workerWrites
    let parked = false
    try {
      const sleeps = lifecycle.registered({
        generation: current,
        address: effective,
        width,
        buffer,
      })
      if (terminal()) result = TRAP
      else if (!sleeps) result = WaitResult.OK
      else {
        // Let the native comparison decide mismatch even if a pending handler prevents sleep.
        const pending = signals?.dispatcher.shouldInterruptWait(signals.park)
        // The native wait may finish inside a copy pause. Keep the result local
        // and retire its registration before any park on the image wake word.
        parked = writer?.park() ?? false
        result = nativeWait(buffer, effective, expected, pending ? 0n : timeout)
        if (pending && timeout !== 0n && result === WaitResult.TIMED_OUT) result = WaitResult.OK
      }
    } finally {
      atomicsStore(cells, WaitCell.Generation, NO_WAIT_GENERATION)
      lifecycle.cleared(current)
    }
    return leaveWait(result, parked ? writer : undefined)
  }

  function leaveWait(waited: number, writer: typeof workerWrites): number {
    const result = resumeWait(waited, writer)
    if (result === TRAP) return TRAP
    // Guest reentry can itself wait, stop or unwind. Only a stop at the native boundary
    // overrides the result. A later stop still parks before we return to the caller.
    if (!signals) return result
    signals.dispatcher.dispatchAfterWait(signals.park)
    lifecycle.resumed()
    return terminal() ? TRAP : result
  }

  function resumeWait(result: number, writer: typeof workerWrites): number {
    // A fatal wake traps in the Wasm wrapper. Calling the ordinary resume hook
    // first would throw a JS exception that guest catch_all can intercept.
    let resumed = false
    try {
      if (terminal() || result === TRAP) return TRAP
      const stopped = lifecycle.resumed()
      writer?.resume()
      resumed = true
      if ((stopped || writer) && terminal()) return TRAP
      return stopped ? WaitResult.OK : result
    } catch (error) {
      // Death can also win while resume is parked on a copy or job stop.
      if (writer && terminal()) return TRAP
      throw error
    } finally {
      if (!resumed) writer?.leavePark()
    }
  }

  function load(
    buffer: SharedArrayBuffer,
    address: number,
    expected: number | bigint,
  ): number | bigint {
    return typeof expected === "bigint"
      ? atomicsLoad(new BigInt64ArrayConstructor(buffer), address / WAIT64_BYTES)
      : atomicsLoad(new Int32ArrayConstructor(buffer), address / WAIT32_BYTES)
  }

  function nativeWait(
    buffer: SharedArrayBuffer,
    address: number,
    expected: number | bigint,
    timeout: bigint,
  ): number {
    const milliseconds = hostWaitMs(timeout)
    const result =
      typeof expected === "bigint"
        ? atomicsWait(
            new BigInt64ArrayConstructor(buffer),
            address / WAIT64_BYTES,
            expected,
            milliseconds,
          )
        : atomicsWait(
            new Int32ArrayConstructor(buffer),
            address / WAIT32_BYTES,
            expected,
            milliseconds,
          )
    if (result === "ok") return WaitResult.OK
    return result === "not-equal" ? WaitResult.NOT_EQUAL : WaitResult.TIMED_OUT
  }

  return {
    __waffle_wait32(address: number, expected: number, timeout: bigint, offset: number): number {
      return wait(address, expected, timeout, offset)
    },
    __waffle_wait64(address: number, expected: bigint, timeout: bigint, offset: number): number {
      return wait(address, expected, timeout, offset)
    },
  }
}
