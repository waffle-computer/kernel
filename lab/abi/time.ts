/** A point in time as files have it: whole seconds since 1970, and nanoseconds. One number for both would round them. */
export interface Time {
  seconds: number
  nanos: number
}
export const newTime = (): Time => ({ seconds: 0, nanos: 0 })
/** In place of a time: whenever the change is made, as `UTIME_NOW` for `utimensat`. */
export const NOW: Readonly<Time> = { seconds: 0, nanos: 0x3fffffff }

/** What a pipe answers, which has no times. */
export const EPOCH: Readonly<Time> = newTime()
export function copyTime(to: Time, { seconds, nanos }: Readonly<Time>): void {
  to.seconds = seconds
  to.nanos = nanos
}

const SECOND_MS = 1000
const SECOND_NS = 1_000_000_000n
const MS_NS = 1e6

/** `ms` is what a clock says, with a fraction. */
export function setMs(time: Time, ms: number): void {
  time.seconds = Math.floor(ms / SECOND_MS)
  time.nanos = Math.floor((ms - time.seconds * SECOND_MS) * MS_NS)
}
export const msOf = ({ seconds, nanos }: Time): number => seconds * SECOND_MS + nanos / MS_NS
/** What a program passes as nanoseconds since 1970. It may be before that. */
export function timeOfNs(ns: bigint): Time {
  const nanos = ((ns % SECOND_NS) + SECOND_NS) % SECOND_NS
  return { seconds: Number((ns - nanos) / SECOND_NS), nanos: Number(nanos) }
}

const HALF = 0x10000
/** A second in nanoseconds is this times 2^9. */
const ODD_PART = 1_953_125
/** Nanoseconds since 1970 as the two halves of 64 bits. That has more digits than a number keeps, and a BigInt would be garbage. */
export function writeTime(view: DataView, at: number, seconds: number, nanos: number): void {
  const upper = Math.floor(seconds / HALF)
  // In units of 2^25 nanoseconds.
  const scaled = upper * ODD_PART
  const high = Math.floor(scaled / 0x80)
  const low = (scaled - high * 0x80) * 0x2000000 + (seconds - upper * HALF) * 1e9 + nanos
  view.setUint32(at, low % 0x1_0000_0000, true)
  view.setUint32(at + 4, high + Math.floor(low / 0x1_0000_0000), true)
}
