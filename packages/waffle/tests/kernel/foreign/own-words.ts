/** Whether bytes that a program has printed can be its own. */

/**
 * A program can print many short pieces, one after the other, and then no word is whole. But for so many bytes there would
 * have to be more than ten of them in a row without a longer one. Results that the kernel has written are shorter too.
 */
const MOST_BETWEEN_WORDS = 64

/** The first bytes of `printed` that go on for too long without a word of `own`. Each letter is a byte. */
export function strangeIn(printed: string, own: ReadonlySet<number>): string | undefined {
  let word = 0
  let end = 0
  for (let at = 0; at < printed.length; at++) {
    word = (word >>> 8) | (printed.charCodeAt(at) << 24)
    if (at < 3 || !own.has(word)) continue
    if (at - 3 - end >= MOST_BETWEEN_WORDS) return printed.slice(end, at - 3)
    end = at + 1
  }
  return printed.length - end >= MOST_BETWEEN_WORDS ? printed.slice(end) : undefined
}
