// The buffers of one gathered read or write, as a list of views that are never copied here.
import {
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
} from "../../proc/intrinsics/core.js"

const BytesConstructor = Uint8Array

export function totalLength(chunks: readonly Uint8Array[]): number {
  let total = 0
  for (let index = 0; index < chunks.length; index++) total += typedArrayLength(chunks[index]!)
  return total
}

/** `chunk` after its first `skip` bytes, without consulting guest-mutable prototypes. */
function bytesAfter(chunk: Uint8Array, skip: number): Uint8Array {
  const at = typedArrayByteOffset(chunk) + skip
  return new BytesConstructor(typedArrayBuffer(chunk), at, typedArrayLength(chunk) - skip)
}

/** The chunks after their first `skip` bytes, without copying guest memory. */
export function remaining(chunks: readonly Uint8Array[], skip: number): Uint8Array[] {
  const rest: Uint8Array[] = []
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index]!
    const length = typedArrayLength(chunk)
    if (skip >= length) {
      skip -= length
      continue
    }
    rest[rest.length] = skip ? bytesAfter(chunk, skip) : chunk
    skip = 0
  }
  return rest
}

/**
 * Repeat `write` on what is left of `chunks` until it took every byte. `write` also gets the count
 * of bytes before those. An error after some bytes ends the write with their count.
 */
export function writeAll(
  chunks: readonly Uint8Array[],
  write: (rest: readonly Uint8Array[], done: number) => number,
): number {
  const total = totalLength(chunks)
  let done = 0
  for (;;) {
    const result = write(done ? remaining(chunks, done) : chunks, done)
    if (result <= 0) return done || result
    done += result
    if (done >= total) return done
  }
}
