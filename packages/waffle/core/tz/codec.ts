import type { ZoneEntry } from "./lookup.js"

// Pinned slim zic emits a 44-byte header, one six-byte type and a NUL before the second header.
const HEADER_BYTES = 44
const SECOND_HEADER = HEADER_BYTES + 7
export const TZIF_MAGIC = 0x545a6966
export const DELTA_MAGIC = 0x545a646c // TZdl
export const TRANSITIONS = SECOND_HEADER + HEADER_BYTES
const TIME_COUNT = SECOND_HEADER + 32
export const TIME_BYTES = 8
export const LOW_WORD = 4

export function transitionEnd(view: DataView, start: number, end: number, magic: number): number {
  const count = view.getUint32(start + TIME_COUNT)
  const limit = start + TRANSITIONS + count * TIME_BYTES
  // Each transition also needs one local time type index after the timestamps.
  if (
    view.getUint32(start) !== magic ||
    view.getUint32(start + SECOND_HEADER) !== TZIF_MAGIC ||
    limit + count > end
  ) {
    throw new Error("Invalid slim TZif transition table")
  }
  return limit
}

/** High words stay literal. Unsigned 32-bit addition reverses subtraction even across wrap. */
function restoreTimes(view: DataView, start: number, limit: number): void {
  if (view.getUint32(start) === TZIF_MAGIC) return
  let previous = 0
  for (let pos = start + TRANSITIONS + LOW_WORD; pos < limit; pos += TIME_BYTES) {
    previous = (previous + view.getUint32(pos)) >>> 0
    view.setUint32(pos, previous)
  }
  view.setUint32(start, TZIF_MAGIC)
}

/** Validate all ranges before publication. Restore each zone once in the private gzip output. */
export function unpackTzif(packed: Uint8Array, lengths: readonly number[], size: number) {
  if (packed.length !== size) {
    throw new Error(`Decoded TZif archive size mismatch: got ${packed.length}, expected ${size}`)
  }
  const view = new DataView(packed.buffer, packed.byteOffset, packed.length)
  const starts = new Uint32Array(lengths.length + 1)
  const limits = new Uint32Array(lengths.length)
  for (let i = 0; i < lengths.length; i++) {
    const start = starts[i]!
    const end = start + lengths[i]!
    starts[i + 1] = end
    limits[i] = transitionEnd(view, start, end, DELTA_MAGIC)
  }
  if (starts[lengths.length] !== size) throw new Error("Invalid TZif index length")
  return {
    copy() {
      for (let i = 0; i < limits.length; i++) restoreTimes(view, starts[i]!, limits[i]!)
      return packed.slice()
    },
    entry({ blobIndex, offset, byteLength, id }: ZoneEntry) {
      const end = offset + byteLength
      if (starts[blobIndex] !== offset || starts[blobIndex + 1] !== end) {
        throw new RangeError(`TZif slice out of bounds for ${id}`)
      }
      restoreTimes(view, offset, limits[blobIndex]!)
      return packed.slice(offset, end)
    },
  }
}
