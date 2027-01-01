/**
 * What a call answers that has two numbers, or one of 64 bits, as `Reply` and `LongAnswer` in `crates/kernel/abi`. JavaScript gets the
 * upper half from the call and the lower one from `RustCore.more`, see `forJavaScript` in `scripts/kernel-module.ts` for why.
 */
const HALF = 32n
/** Both halves as one number. `lower` has no sign. */
export const longOf = (upper: number, lower: number): bigint =>
  (BigInt(upper) << HALF) | BigInt(lower)
