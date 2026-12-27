/**
 * Times as the store and the disk keep them, and as WASI hands them to programs: nanoseconds since 1970, a signed
 * 64-bit number in two words with the low half first. A double of milliseconds would lose part of what a program has
 * set. Every change of a file needs the time, so that goes without a BigInt.
 */
const HIGH = 2 ** 32
const NS_PER_MS = 1e6
/** Where the high half is, seen from the low one. */
const HIGH_WORD = 1

/** For `utimes`: the time that it is. No program can mean this one. */
export const TIME_NOW = -(2n ** 63n)

/** The low half of the time that is `ms` whole milliseconds, as a signed word. */
export const lowOf = (ms: number): number => Math.imul(ms, NS_PER_MS)
/** The high half. The product is not exact, but wrong by far less than one of these. */
export const highOf = (ms: number): number =>
  Math.round((ms * NS_PER_MS - (lowOf(ms) >>> 0)) / HIGH)

/** `ms` can have a fraction. */
export const nsOf = (ms: number): bigint =>
  BigInt(Math.floor(ms)) * 1_000_000n + BigInt(Math.floor((ms % 1) * NS_PER_MS))
export const msAt = (words: Int32Array, at: number): number => msOf(nsAt(words, at))
export const msOf = (ns: bigint): number => Number(ns / 1_000_000n)
export const nsAt = (words: Int32Array, at: number): bigint =>
  (BigInt(words[at + 1]!) << 32n) | BigInt(words[at]! >>> 0)
/** The same while others may change it. Half of one time and half of the next could be seconds too late. */
export function settledNsAt(words: Int32Array, at: number): bigint {
  for (;;) {
    const high = Atomics.load(words, at + HIGH_WORD)
    const time = nsAt(words, at)
    if (Atomics.load(words, at + HIGH_WORD) === high) return time
  }
}
export function putNs(words: Int32Array, at: number, ns: bigint): void {
  words[at] = Number(BigInt.asIntN(32, ns))
  words[at + 1] = Number(BigInt.asIntN(32, ns >> 32n))
}
