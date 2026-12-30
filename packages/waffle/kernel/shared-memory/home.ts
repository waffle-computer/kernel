import { StoreNotes } from "./exchange/contract.ts"

/** What a piece takes in a home, together with its publication note. */
export const PIECE_WITH_NOTE = StoreNotes.piece + BigUint64Array.BYTES_PER_ELEMENT

/** A home contains all its data first, then a publication note for each piece. */
export function dataBytes(buffer: SharedArrayBuffer): number {
  const pieces = buffer.byteLength / PIECE_WITH_NOTE
  if (buffer.growable || !Number.isInteger(pieces) || pieces === 0)
    throw new RangeError("Invalid shared file buffer")
  return pieces * StoreNotes.piece
}

/** The core has registered a waiter and pinned the part. Compare the file
 * word itself without waiting for the current copy or the part's Busy. */
export function futexWord(buffer: SharedArrayBuffer, offset: number, width: number): bigint {
  const at = offset >>> 0
  if (at + width > dataBytes(buffer)) throw new RangeError("Wait outside shared file data")
  if (width === Uint32Array.BYTES_PER_ELEMENT)
    return BigInt(Atomics.load(new Uint32Array(buffer, at, 1), 0))
  if (width === BigUint64Array.BYTES_PER_ELEMENT)
    return Atomics.load(new BigUint64Array(buffer, at, 1), 0)
  throw new RangeError("Invalid shared wait width")
}
