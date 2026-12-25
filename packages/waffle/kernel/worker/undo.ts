/**
 * How a packed program becomes again what it was before `pack`, byte for byte. The tool that makes copies of functions reads
 * only that, and a page needs it when it can't get the files that the build has made.
 *
 * Most of a prepared program stays as it is. So the build notes what is different, from the first byte of the packed program
 * on: so many bytes are the same, so many were added, and these were there instead. That is a kilobyte for `bash`.
 */
import { Cursor, HEADER_BYTES, joined, Section, sections, u32 } from "./wasm-code.ts"

/** The first section that `pack` adds. The list ends where it begins. */
export const UNDO_SECTION = "waffle.undo"
const BITS = 7
const MORE = 1 << BITS
/** Of a number with 32 bits. */
const MOST_BYTES = 5

/** `pieces` make the packed program, and those that are from `program` are views of it, in their order. */
export function undoOf(program: Uint8Array, pieces: readonly Uint8Array[]): Uint8Array {
  const list: ArrayLike<number>[] = []
  let same = 0
  let added = 0
  /** Everything before this place in `program` is noted, or is one of the bytes that are the same. */
  let at = 0
  const note = (gone: Uint8Array): void =>
    void list.push(u32(same).concat(u32(added), u32(gone.length)), gone)
  for (const piece of pieces) {
    if (piece.buffer !== program.buffer) {
      added += piece.length
      continue
    }
    if (piece.length === 0) continue
    const from = piece.byteOffset - program.byteOffset
    if (added > 0 || from !== at) {
      note(program.subarray(at, from))
      same = added = 0
    }
    same += piece.length
    at = from + piece.length
  }
  note(program.subarray(at))
  return joined(list)
}

/**
 * Only for a program that the page vouches for. Still nothing is copied before every place and every length in the list has
 * turned out to be inside the file.
 */
export function undone(packed: Uint8Array): Uint8Array<ArrayBuffer> {
  const { list, end } = listIn(packed)
  const cursor = new Cursor(list)
  const pieces: Uint8Array[] = []
  let at = 0
  while (cursor.at < list.length) {
    const [same, added, gone] = [numberAt(cursor), numberAt(cursor), numberAt(cursor)]
    const next = at + same + added
    if (next > end || cursor.at + gone > list.length) broken()
    pieces.push(packed.subarray(at, at + same), list.subarray(cursor.at, cursor.at + gone))
    cursor.pass(gone)
    at = next
  }
  if (at !== end) broken()
  return joined(pieces)
}
/** The list, and where the packed program had its end before `pack` added sections. */
function listIn(packed: Uint8Array): { readonly list: Uint8Array; readonly end: number } {
  let end = HEADER_BYTES
  for (const part of sections(packed)) {
    const cursor = new Cursor(packed, part.from)
    if (part.id === Section.CUSTOM && cursor.name() === UNDO_SECTION)
      return { list: packed.subarray(cursor.at, part.end), end }
    end = part.end
  }
  return broken()
}
function numberAt(cursor: Cursor): number {
  let value = 0
  for (let i = 0; i < MOST_BYTES && cursor.at < cursor.bytes.length; i++) {
    const byte = cursor.byte()
    value += (byte % MORE) * 2 ** (i * BITS)
    if (byte < MORE) return value
  }
  return broken()
}
function broken(): never {
  throw new Error("the list of what the build changed in this program is broken")
}
