/** What is kept of a terminal's output, and where a new screen can begin with it. */
import { expect, test } from "bun:test"
import {
  KeptOutput,
  NOTHING_YET,
} from "../../../../../../kernel/page/api/tabs/terminals/kept-output.ts"

const [enc, dec] = [new TextEncoder(), new TextDecoder()]
function printed(size: number, ...pieces: readonly string[]): KeptOutput {
  const kept = new KeptOutput(size)
  for (const piece of pieces) kept.add(enc.encode(piece))
  return kept
}
const text = (kept: KeptOutput, from: number): string => dec.decode(kept.since(from))

test("everything is there until there is too much of it", () => {
  const kept = printed(8, "abc", "defgh")
  expect([kept.first, kept.end, kept.start(), text(kept, 0), text(kept, 5)]).toEqual([
    0,
    8,
    0,
    "abcdefgh",
    "fgh",
  ])
  expect([kept.has(0), kept.has(8), kept.has(NOTHING_YET)]).toEqual([true, true, false])
})
test("only the last bytes stay, however they come", () => {
  for (const pieces of [["abcdefghij"], ["abc", "defghij"], Array.from("abcdefghij")]) {
    const kept = printed(4, ...pieces)
    expect([kept.first, kept.end, text(kept, 6), text(kept, 9)]).toEqual([6, 10, "ghij", "j"])
    expect([kept.has(5), kept.has(6)]).toEqual([false, true])
  }
})
test("it can keep more from now on, and forgets nothing for that", () => {
  const kept = printed(4, "abcdef")
  kept.grow(8)
  kept.add(enc.encode("ghij"))
  expect([kept.first, text(kept, 2)]).toEqual([2, "cdefghij"])
  kept.grow(2)
  expect(text(kept, 2)).toBe("cdefghij")
})
test.each([
  ["after the first line end that is left", "one\ntwo\nthree\n", 8, 8],
  ["at the first sequence, when a program ends no lines", "\x1b[1mone\x1b[2mtwo", 8, 7],
  ["with the last character of a truncated escape when no boundary remains", "\x1b[31m", 3, 4],
  ["with the last character, when there is neither", "0123456789", 4, 9],
  ["with a whole character, when there is neither", "0123456é", 4, 7],
  ["with the character that the output is in the middle of", "0123456\u{1f9c7}".slice(0, -1), 4, 7],
])("after a cut a new screen begins %s", (_, all, size, start) => {
  expect(printed(size, all).start()).toBe(start)
})

test("a ring containing only UTF-8 continuation bytes starts after them", () => {
  const kept = printed(1, "é")
  expect(kept.start()).toBe(kept.end)
})

test("the start stays within every retained suffix, including an empty one", () => {
  const bytes = enc.encode("a\n\x1b[31mé🧇")
  for (let size = 1; size <= bytes.length; size++) {
    const kept = new KeptOutput(size)
    kept.add(bytes)
    // Resize history can retire more bytes than the ring itself evicted.
    for (let first = kept.first; first <= kept.end; first++) {
      kept.first = first
      const start = kept.start()
      expect(start).toBeGreaterThanOrEqual(kept.first)
      expect(start).toBeLessThanOrEqual(kept.end)
    }
  }
})
