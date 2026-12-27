/** Bytes in a few letters: short text as it is, and all else as a digest. */
const SHORT = 40
const PRINTED = /^[\x20-\x7e\n\r\t]*$/
/** FNV-1a. */
const [BEGIN, FACTOR] = [0x811c9dc5, 0x01000193] as const
export function digest(bytes: Iterable<number>): string {
  let sum: number = BEGIN
  for (const byte of bytes) sum = Math.imul(sum ^ byte, FACTOR)
  return (sum >>> 0).toString(16).padStart(8, "0")
}
/** One byte again and again, as many files of the tests have it. */
const isOneByte = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === bytes[0])
export function bytesIn(bytes: Uint8Array): string {
  const { length } = bytes
  if (length === 0) return "nothing"
  const text = length <= SHORT ? String.fromCharCode(...bytes) : "\0"
  if (PRINTED.test(text)) return JSON.stringify(text)
  if (isOneByte(bytes)) return `${length} × ${bytes[0]}`
  if (length <= SHORT / 4) return `[${bytes.join(" ")}]`
  return `${length} bytes #${digest(bytes)}`
}
/** Of a longer text only the beginning is told. */
const [LONG, BEGINNING] = [240, 120] as const
export function shortened(text: string): string {
  if (text.length <= LONG) return text
  const sum = digest(new TextEncoder().encode(text))
  return `${text.slice(0, BEGINNING)}… (${text.length} letters #${sum})`
}
