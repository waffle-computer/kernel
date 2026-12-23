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

/** The last bytes of a file that was prepared when it was built. Anybody can write them, so they say nothing about who made it. */
export const PREPARED_END = `"waffle":"prepared"}`
export const endsAsPrepared = (source: Uint8Array): boolean =>
  new TextDecoder().decode(source.slice(-PREPARED_END.length)) === PREPARED_END
