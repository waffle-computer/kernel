/** Bytes in a few letters: short text as it is, and all else as a digest. */
const SHORT = 40
const PRINTED = /^[\x20-\x7e\n\r\t]*$/
/** FNV-1a. */
const [BEGIN, FACTOR] = [0x811c9dc5, 0x01000193] as const
function sumOf(bytes: Iterable<number>): number {
  let sum: number = BEGIN
  for (const byte of bytes) sum = Math.imul(sum ^ byte, FACTOR)
  return sum
}
export const digest = (bytes: Iterable<number>): string => lettersOf(sumOf(bytes))
export const sumOfText = (text: string): number => sumOf(new TextEncoder().encode(text))
export const lettersOf = (sum: number): string => (sum >>> 0).toString(16).padStart(8, "0")
/** Odd numbers whose bits are well spread. */
const [ONE_FACTOR, OTHER_FACTOR] = [0x9e3779b1, 0x85ebca6b] as const
/** For whole words. FNV-1a carries no bit of them downwards, so two that differ in high bits could make up for each other. */
export function mixed(sum: number, word: number): number {
  const some = Math.imul(sum ^ word, ONE_FACTOR)
  const more = Math.imul(some ^ (some >>> 15), OTHER_FACTOR)
  return more ^ (more >>> 13)
}
/** Most of them may be 0. */
export function digestOfWords(words: Int32Array): string {
  let sum: number = BEGIN
  for (let at = 0; at < words.length; at++)
    if (words[at] !== 0) sum = mixed(mixed(sum, at), words[at]!)
  return lettersOf(sum)
}
export const digestOfText = (text: string): string => lettersOf(sumOfText(text))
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
  return `${text.slice(0, BEGINNING)}… (${text.length} letters #${digestOfText(text)})`
}
