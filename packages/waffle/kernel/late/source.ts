/** What stands for contents that are not in the volume: eight words, a SHA-256 of them with its bytes in their order. */
import { ownBytes } from "../../core/own-bytes.ts"

export const hexOf = (source: Int32Array): string =>
  Array.from(new Uint8Array(source.buffer, source.byteOffset, source.byteLength), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")

const HEX = 16
/** Two of them write a byte. */
const DIGITS = 2
/** The other way round, for a hash that a build has written down. Not every project that uses these types knows `Uint8Array.fromHex`. */
export function wordsOf(hex: string): Int32Array {
  const byteAt = (_: unknown, at: number): number =>
    Number.parseInt(hex.slice(at * DIGITS, (at + 1) * DIGITS), HEX)
  return new Int32Array(Uint8Array.from({ length: hex.length / DIGITS }, byteAt).buffer)
}

/** `bytes` may be shared or in a buffer that can grow, which the browser's own hash does not take. Of others it makes its own copy. */
export async function sourceOf(bytes: Uint8Array): Promise<Int32Array> {
  const own = isPlain(bytes) ? bytes : ownBytes(bytes)
  return new Int32Array(await crypto.subtle.digest("SHA-256", own))
}
const isPlain = (bytes: Uint8Array): bytes is Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer && !bytes.buffer.resizable
export const isSameSource = (one: Int32Array, other: Int32Array): boolean =>
  one.every((word, i) => word === other[i])
