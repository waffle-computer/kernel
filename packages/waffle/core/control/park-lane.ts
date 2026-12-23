import {
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  objectFreeze,
} from "../../proc/intrinsics/core.ts"

/**
 * A supervised wait's registration (`interrupt/wait.ts` writes it): generation, effective guest
 * address and width. Generation `0` means no wait is registered.
 */
export const WAIT_REGISTRATION_WORDS = 3
/** Cells of one wait registration; the generation cell is published last and is 0 when idle. */
export const WaitCell = objectFreeze({
  Generation: 0,
  Address: 1,
  Width: 2,
} as const)
export const NO_WAIT_GENERATION = 0
/** Bytes `memory.atomic.wait32` and `wait64` compare: the values of a `Width` cell. */
export const WAIT32_BYTES = Int32ArrayConstructor.BYTES_PER_ELEMENT as 4
export const WAIT64_BYTES = BigInt64ArrayConstructor.BYTES_PER_ELEMENT as 8
export type WaitWidth = typeof WAIT32_BYTES | typeof WAIT64_BYTES
/** The first generation an image's waits issue, and the one they wrap back to. */
const FIRST_WAIT_GENERATION = 1
/** The last generation before the counter wraps; generations always fit the Int32 cell. */
export const MAX_WAIT_GENERATION = 0x7fffffff

/** The generation after `generation`: the counter wraps past the maximum and skips `0`. */
export function nextWaitGeneration(generation: number): number {
  return generation === MAX_WAIT_GENERATION ? FIRST_WAIT_GENERATION : generation + 1
}

export interface WaitRegistration {
  readonly generation: number
  readonly address: number
  readonly width: WaitWidth
}
