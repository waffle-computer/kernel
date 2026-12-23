/**
 * Gives a program its memory from outside instead of letting the engine make it with the instance. The part beside the program
 * needs the same memory, and has to be there first. A kernel with a Rust core would pack its programs like this once, when
 * they are built. Here it is done when a program is compiled.
 */
const HEADER_BYTES = 8
const IMPORTS = 2
const MEMORY = 5
const HAS_MAXIMUM = 1
const SHARED = 2
const MEMORY_IMPORT = [3, 0x65, 0x6e, 0x76, 6, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 2]

export interface Limits {
  readonly initial: number
  readonly maximum?: number
}
export interface Outside {
  readonly bytes: Uint8Array<ArrayBuffer>
  /** Undefined for a program that gets its memory from outside anyway. */
  readonly memory: Limits | undefined
}
function varint(bytes: Uint8Array, at: number): readonly [value: number, next: number] {
  let value = 0
  for (let shift = 0; ; shift += 7) {
    const byte = bytes[at++]!
    value |= (byte & 0x7f) << shift
    if (!(byte & 0x80)) return [value >>> 0, at]
  }
}
function putVarint(value: number): number[] {
  const bytes: number[] = []
  for (let left = value; ;) {
    const low = left & 0x7f
    left >>>= 7
    bytes.push(left === 0 ? low : low | 0x80)
    if (left === 0) return bytes
  }
}
interface Section {
  readonly id: number
  readonly start: number
  readonly from: number
  readonly end: number
}
function sectionsOf(bytes: Uint8Array): Section[] {
  const sections: Section[] = []
  for (let start = HEADER_BYTES; start < bytes.length;) {
    const [size, from] = varint(bytes, start + 1)
    sections.push({ id: bytes[start]!, start, from, end: from + size })
    start = from + size
  }
  return sections
}
/** The import comes last, so no other index changes. The memory is number 0 as before. */
export function memoryOutside(bytes: Uint8Array<ArrayBuffer>): Outside {
  const sections = sectionsOf(bytes)
  const own = sections.find(({ id }) => id === MEMORY)
  const imports = sections.find(({ id }) => id === IMPORTS)
  if (!own || !imports) return { bytes, memory: undefined }
  const [count, limits] = varint(bytes, own.from)
  const flags = bytes[limits]!
  if (count !== 1 || (flags & SHARED) !== 0) return { bytes, memory: undefined }
  const [initial, next] = varint(bytes, limits + 1)
  const [imported, first] = varint(bytes, imports.from)
  const more = putVarint(imported + 1)
  const size = more.length + (imports.end - first) + MEMORY_IMPORT.length + (own.end - limits)
  const parts: ArrayLike<number>[] = [
    bytes.subarray(0, imports.start),
    [IMPORTS],
    putVarint(size),
    more,
    bytes.subarray(first, imports.end),
    MEMORY_IMPORT,
    bytes.subarray(limits, own.end),
    bytes.subarray(imports.end, own.start),
    bytes.subarray(own.end),
  ]
  const made = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0))
  let at = 0
  for (const part of parts) {
    made.set(part, at)
    at += part.length
  }
  return {
    bytes: made,
    memory: flags & HAS_MAXIMUM ? { initial, maximum: varint(bytes, next)[0] } : { initial },
  }
}
