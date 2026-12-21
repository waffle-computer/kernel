import {
  atomicsLoad,
  atomicsStore,
  Int32ArrayConstructor,
  numberIsInteger,
} from "../proc/intrinsics/core.js"
import {
  isSharedArrayBuffer,
  sharedArrayBufferByteLength,
  sharedArrayBufferGrowable,
} from "../proc/intrinsics/host.js"

/** Default PTY capacity for command scopes (`runtime.run`). */
export const DEFAULT_COMMAND_PTY_CAPACITY = 64
/** Default PTY capacity for bounded boot roots (indices `0..127`, console at slot `0`). */
export const DEFAULT_BOUNDED_PTY_CAPACITY = 128
/** Default PTY capacity for unbounded desktop boot roots (indices `0..255`, console at slot `0`). */
export const DEFAULT_ROOT_PTY_CAPACITY = 256
/** Hard architectural ceiling on live PTYs per runtime root (matches `ProcessDirectory` ceiling). */
export const MAX_PTYS_HARD = 1_024
/** 24 Int32 words (96 B, 8-byte aligned) per slot: 16 core words + 4 epoll direction seqs + 2 endpoint IDs + 2 err/hup seqs. */
export const TTY_TABLE_SLOT_WORDS = 24
const TTY_TABLE_SLOT_BYTES = TTY_TABLE_SLOT_WORDS * Int32Array.BYTES_PER_ELEMENT
const TTY_TABLE_GROUP_BYTES = BigInt64Array.BYTES_PER_ELEMENT
const TTY_TABLE_ENTRY_BYTES = TTY_TABLE_SLOT_BYTES + TTY_TABLE_GROUP_BYTES
const TTY_TABLE_CONSOLE_BYTES = BigInt64Array.BYTES_PER_ELEMENT
const TTY_TABLE_MIN_BYTES = TTY_TABLE_ENTRY_BYTES + TTY_TABLE_CONSOLE_BYTES

// Slot 0 words 12..14 hold the devfs mount boot timestamp (ns) under a seqlock.
// Stamped once by the filesystem owner (`SharedFilesystem.setTtyTable`, `VfsKernelWorkerHost`,
// or `DevfsDriver`) before the table is published to workers; `TtyTableWriter` never touches them.
const W_TABLE_BOOT_LO = 12
const W_TABLE_BOOT_HI = 13
const W_TABLE_BOOT_SEQ = 14
const bigInt = BigInt

function checkedTtyCapacity(capacity: number): number {
  if (!numberIsInteger(capacity) || capacity < 1 || capacity > MAX_PTYS_HARD) {
    throw new RangeError(`TTY table capacity must be an integer in 1..${MAX_PTYS_HARD}`)
  }
  return capacity
}

/** Byte offset of the session/foreground-group `BigInt64Array` for a table of `capacity` slots. */
export function ttyGroupOffset(capacity: number): number {
  return checkedTtyCapacity(capacity) * TTY_TABLE_SLOT_BYTES
}

/** Byte offset of the 8-byte console identity word for a table of `capacity` slots. */
export function ttyConsoleOffset(capacity: number): number {
  return ttyGroupOffset(capacity) + capacity * TTY_TABLE_GROUP_BYTES
}

/** Fixed byte length of a `TtyTable` SAB for `capacity` slots (`capacity * 104 + 8`). */
export function ttyTableBytes(capacity: number): number {
  return ttyConsoleOffset(capacity) + TTY_TABLE_CONSOLE_BYTES
}

/**
 * Derive the slot capacity of a fixed-length `TtyTable` SAB, or `undefined` if `buffer` is not a
 * valid fixed `TtyTable` SAB (explicitly rejecting growable `SharedArrayBuffer`s even when their
 * current `byteLength` matches a valid fixed table size).
 */
export function tryTtyTableCapacity(buffer: unknown): number | undefined {
  if (!isSharedArrayBuffer(buffer) || sharedArrayBufferGrowable(buffer)) return undefined
  const byteLength = sharedArrayBufferByteLength(buffer)
  if (byteLength < TTY_TABLE_MIN_BYTES) return undefined
  const payloadBytes = byteLength - TTY_TABLE_CONSOLE_BYTES
  if (payloadBytes % TTY_TABLE_ENTRY_BYTES !== 0) return undefined
  const capacity = payloadBytes / TTY_TABLE_ENTRY_BYTES
  if (capacity < 1 || capacity > MAX_PTYS_HARD) return undefined
  return capacity
}

/** Validate a fixed-length `TtyTable` SAB and return its slot capacity. */
export function ttyTableCapacity(buffer: unknown): number {
  const capacity = tryTtyTableCapacity(buffer)
  if (capacity === undefined) throw new TypeError("invalid tty table shared buffer")
  return capacity
}

export function checkedTtyTableWords(buffer: unknown): Int32Array {
  ttyTableCapacity(buffer)
  return new Int32ArrayConstructor(buffer as SharedArrayBuffer)
}

export function readTtyTableBootTime(words: Int32Array): bigint {
  for (;;) {
    const before = atomicsLoad(words, W_TABLE_BOOT_SEQ)
    if ((before & 1) !== 0) continue
    const lo = bigInt(atomicsLoad(words, W_TABLE_BOOT_LO) >>> 0)
    const hi = bigInt(atomicsLoad(words, W_TABLE_BOOT_HI) >>> 0)
    const after = atomicsLoad(words, W_TABLE_BOOT_SEQ)
    if (before === after) return (hi << 32n) | lo
  }
}

/**
 * Stamp an unstamped (`0n`) `TtyTable` buffer once with its mounted devfs boot timestamp under its
 * seqlock; accept an already-matching buffer without writing; reject a foreign-mount timestamp.
 */
export function stampTtyTableBootTimeOnce(buffer: SharedArrayBuffer, timeNs: bigint): void {
  if (timeNs <= 0n) throw new RangeError("devfs boot timestamp must be positive")
  const words = checkedTtyTableWords(buffer)
  const current = readTtyTableBootTime(words)
  if (current === timeNs) return
  if (current !== 0n) {
    throw new RangeError("TTY table boot timestamp does not match devfs mount")
  }
  const seq = atomicsLoad(words, W_TABLE_BOOT_SEQ)
  atomicsStore(words, W_TABLE_BOOT_SEQ, (seq + 1) | 0)
  atomicsStore(words, W_TABLE_BOOT_LO, Number(timeNs & 0xffff_ffffn) | 0)
  atomicsStore(words, W_TABLE_BOOT_HI, Number((timeNs >> 32n) & 0xffff_ffffn) | 0)
  atomicsStore(words, W_TABLE_BOOT_SEQ, (seq + 2) | 0)
}
