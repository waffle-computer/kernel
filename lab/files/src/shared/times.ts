/**
 * A time in two words of an inode: the lower 32 bits of its seconds, then nanoseconds with two more bits of the seconds
 * above them. That reaches from 1901 to 2446, as in ext4.
 */
const NANO_BITS = 30
const NANOS = (1 << NANO_BITS) - 1
const HIGH = 2 ** 32
export const EARLIEST = -(2 ** 31)
export const LATEST = 2 ** 34 - 2 ** 31 - 1

export const secondsAt = (w: Int32Array, at: number): number => w[at]! + (w[at + 1]! >>> NANO_BITS) * HIGH
export const nanosAt = (w: Int32Array, at: number): number => w[at + 1]! & NANOS
/** The second word. The first one is `seconds`, cut to 32 bits. */
export const upperWord = (seconds: number, nanos: number): number => nanos | (((seconds - (seconds | 0)) / HIGH) << NANO_BITS)
