import { GONE } from "./calls.ts"
import { EINVAL, SignalMode } from "./wire.ts"
import { handles } from "./handling.ts"
import { P, Signal as Sig } from "../tables/layout.ts"
import type { Task } from "../worker/task/task.ts"
import type { WorkerCalls } from "../worker/task/binding.ts"
/** What `kill` calls all processes but the caller and number 1. */
export const EVERYBODY = -1

export const SPACE_CHILD_STOP = 0x100

export const SPACE_CHILD_WAIT = 0x200

/** `SignalMode.CRITICAL_ENTER` of a program that is about to call `vfork`. */
const ENTER_VFORK = SignalMode.CRITICAL_ENTER | 0x400

/** `SI_TKILL`. */
export const FROM_THREAD = -6

/** The number that libc gives the signal of `pthread_cancel`. */
export const LIBC_CANCEL = 34

export const CANCEL_BIT = 1n << BigInt(LIBC_CANCEL - 1)

/** The tables have signals 1 to 31, each at the bit of its number, and that one at bit 0. A guest's mask starts at bit 0. */
export const toBits = (set: bigint): number =>
  (Number(set & 0x7fffffffn) << 1) | (set & CANCEL_BIT ? 1 : 0)

export const fromTables = (signal: number): number =>
  signal === (Sig.CANCEL as number) ? LIBC_CANCEL : signal

/**
 * The modes that are about no signal in particular, as `handleSignalZero` has them. After a dispatching exit the
 * gate around this call runs the handlers that are due. It answers 1 when a call was cut short meanwhile and may be
 * made again, unless one of those handlers says no.
 */
export function signalZero(calls: WorkerCalls, p: Task, mode: number): number {
  const { kernel } = calls
  p.borrowed = mode === ENTER_VFORK
  switch (p.borrowed ? SignalMode.CRITICAL_ENTER : mode) {
    case SignalMode.CRITICAL_ENTER:
      kernel.critical(p.slot, 1)
      return 0
    case SignalMode.CRITICAL_EXIT:
      // The answer and not a later look, because from here on the signal counts as handled.
      return kernel.critical(p.slot, -1) || !calls.gone(p) ? 0 : GONE
    case SignalMode.CRITICAL_EXIT_DISPATCH:
      return endCritical(calls, p)
    case SignalMode.DEFAULT:
      return fromTables(take(calls, p))
    default:
      return -EINVAL
  }
}

function endCritical(calls: WorkerCalls, p: Task): number {
  const { kernel } = calls
  kernel.critical(p.slot, -1)
  if (calls.gone(p)) return GONE
  if (!p.restarts || kernel.proc(p.slot, P.Critical) > 0) return 0
  p.restarts = false
  return 1
}

export function take(calls: WorkerCalls, p: Task): number {
  const signal = calls.kernel.claimSignal(p.slot)
  handles(p, signal)
  return signal
}
