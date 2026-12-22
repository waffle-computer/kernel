// What a program that can fork needs beside its own module: the replay code, and which of its
// exported accessors reach the stack pointer and the continuation state.
import { ContinuationAbi } from "../../../packages/waffle/interrupt/continuation-abi.ts"
import { extractRewindMap, lazyOrdinalsOf } from "../../../packages/waffle/interrupt/rewind-map.ts"

export interface ForkParts {
  readonly companion: WebAssembly.Module
  /** Table slots that the companion fills. */
  readonly ordinals: readonly number[]
  /** Slots of `__wafflify_get_i32` and `__wafflify_set_i32`. */
  readonly stackPointer: number
  readonly started: number
  readonly setMode: number
}
export const { modes: Mode, companion: Companion } = ContinuationAbi

export function forkParts(source: Uint8Array, companion: WebAssembly.Module): ForkParts {
  const map = extractRewindMap(source)
  const { getGlobals, setGlobals } = map.accessors[0]!
  return {
    companion,
    ordinals: lazyOrdinalsOf(map),
    stackPointer: getGlobals.indexOf(map.savedGlobals[0]!.index),
    started: getGlobals.indexOf(map.startedGlobal!),
    setMode: setGlobals.indexOf(map.modeGlobal!),
  }
}
