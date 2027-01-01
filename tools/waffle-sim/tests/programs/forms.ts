/** Ways in which a program names elements of shared memory, and those that go past the scheduler. */

/** Each of the forms touches this word once. Eight bytes can begin there too. */
export const TOUCHED = 6
interface Holder {
  readonly missing?: Holder
  readonly words?: Int32Array
  readonly read?: number
  readonly write?: () => void
}
export const forms: readonly ((words: Int32Array, holder: Holder) => unknown)[] = [
  (words) => words[TOUCHED],
  (_, holder) => holder?.words![TOUCHED],
  (words, holder) => holder.missing?.words![words[TOUCHED]!] ?? words[TOUCHED],
  (words) =>
    new DataView(words.buffer, words.BYTES_PER_ELEMENT).getUint32(
      (TOUCHED - 1) * words.BYTES_PER_ELEMENT,
      true,
    ),
  (words) => new DataView(words.buffer).getBigInt64(TOUCHED * words.BYTES_PER_ELEMENT, true),
  (words) => (words[TOUCHED] = 1),
  (_, holder) => holder.words?.[TOUCHED],
  (words, holder) => {
    const { read = words[TOUCHED] } = holder
    return read
  },
  (words, holder) => {
    const { write = () => void (words[TOUCHED] = 2) } = holder
    write()
  },
  (words) => words.subarray(TOUCHED, TOUCHED + 1).join(),
]
export function past(words: Int32Array): readonly (() => unknown)[] {
  const shared = words.buffer
  return [
    () => new Int32Array(words),
    () => new DataView(shared).getUint32(0),
    () => new DataView(shared).getUint32(1, true),
    () => new DataView(shared).setUint32(0, 1, true),
    // Eight bytes that begin in the middle of eight.
    () => new DataView(shared).getBigInt64(4, true),
    () => new DataView(shared).setFloat64(4, 1, true),
    () => Array.from(words),
    () => words.indexOf(1),
    () => words.subarray(1).at(0),
    () => shared.slice(0),
    () => JSON.stringify({ words }),
    () => new TextDecoder().decode(words),
    () => Object.values(words),
    () => Object.entries(words),
    () => Object.assign({}, words),
    () => Reflect.get(words, 1),
    () => Reflect.set(words, 1, 1),
    () => Reflect.apply(Math.max, undefined, words),
  ]
}
