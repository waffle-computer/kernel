// Arguments and environment as one flat record: two counts, then NUL-terminated strings.
const encoder = new TextEncoder()
const HEADER_WORDS = 2
const NUL = 0

export function packStrings(args: readonly string[], env: readonly string[]): Uint8Array {
  const text = encoder.encode(args.concat(env).map((value) => `${value}\0`).join(""))
  const record = new Uint8Array(HEADER_WORDS * Int32Array.BYTES_PER_ELEMENT + text.length)
  new Int32Array(record.buffer, 0, HEADER_WORDS).set([args.length, env.length])
  record.set(text, HEADER_WORDS * Int32Array.BYTES_PER_ELEMENT)
  return record
}

/** Each string keeps its terminator. The record is copied first, so its block can be freed. */
export function unpackStrings(record: Uint8Array): { args: Uint8Array[]; env: Uint8Array[] } {
  const own = record.slice()
  const counts = new Int32Array(own.buffer, 0, HEADER_WORDS)
  const all: Uint8Array[] = []
  let at = HEADER_WORDS * Int32Array.BYTES_PER_ELEMENT
  for (let left = counts[0]! + counts[1]!; left > 0; left--) {
    const end = own.indexOf(NUL, at) + 1
    all.push(own.subarray(at, end))
    at = end
  }
  return { args: all.slice(0, counts[0]), env: all.slice(counts[0]) }
}
