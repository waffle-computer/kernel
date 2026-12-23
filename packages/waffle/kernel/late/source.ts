/** What stands for contents that are not in the volume: eight words, a SHA-256 of them with its bytes in their order. */

export const hexOf = (source: Int32Array): string =>
  Array.from(new Uint8Array(source.buffer, source.byteOffset, source.byteLength), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")

/** `bytes` may be shared, which the browser's own hash does not take. */
export async function sourceOf(bytes: Uint8Array): Promise<Int32Array> {
  return new Int32Array(await crypto.subtle.digest("SHA-256", bytes.slice()))
}
export const isSameSource = (one: Int32Array, other: Int32Array): boolean =>
  one.every((word, i) => word === other[i])
