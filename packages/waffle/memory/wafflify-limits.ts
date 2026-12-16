import { PAGE_BYTES, WASM32_MAX_PAGES } from "./wasm-pages.ts"

// Shared by the linker and page ledger. The CI producer loads this before package preparation.
const MIB = 1024 * 1024
/** The largest module the tool reads: `MAX_INPUT_BYTES` in `crates/wafflify/src/module.rs`. */
export const WAFFLIFY_MAXIMUM_INPUT_BYTES = 256 * MIB
/** The memory the driver links with: its static data and stack. */
export const WAFFLIFY_INITIAL_BYTES = 2 * MIB
export const WAFFLIFY_INITIAL_PAGES = WAFFLIFY_INITIAL_BYTES / PAGE_BYTES
/** The linked maximum is all of wasm32. Each call's memory is sized from its input. */
export const WAFFLIFY_MAXIMUM_PAGES = WASM32_MAX_PAGES
export const WAFFLIFY_MAXIMUM_BYTES = WAFFLIFY_MAXIMUM_PAGES * PAGE_BYTES

/** What one call holds besides input-proportional buffers. */
const BASE_BYTES = 16 * MIB
/**
 * Peak tool memory per input byte, with headroom over the peaks measured on real programs scaled
 * to 50, 100 and 150 MB: instrumenting alone peaked at 3.73 times the input, and the fork
 * transform, which a module importing `wafflify.suspend` also needs, at 21.9 times.
 */
export const WafflifyPeakPerInputByte = Object.freeze({
  instrument: 4.25,
  fork: 24,
} as const)

/** The memory one call may use, in bytes, before it is capped to wasm32. */
export function wafflifyMemoryBytes(inputBytes: number, forks: boolean): number {
  const perByte = forks ? WafflifyPeakPerInputByte.fork : WafflifyPeakPerInputByte.instrument
  const bytes = BASE_BYTES + perByte * inputBytes
  return Math.ceil(bytes / PAGE_BYTES) * PAGE_BYTES
}
