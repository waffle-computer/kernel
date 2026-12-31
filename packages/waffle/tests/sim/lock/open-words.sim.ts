/** The rule for a free lock hears of each word that a change has left open, and of none while somebody has the lock. */
import { describe, expect, test } from "bun:test"
import { Head, InodeField } from "../../../kernel/tables/store.ts"
import { OpenWords } from "./open-words.ts"
import { AT } from "./tables.ts"
import { LOCK } from "./watch.ts"

const UNDO = AT.base + Head.UNDO
const TAKEN = 1
const FREE = 0
const sequences = {
  "of an inode": AT.base + AT.inode + 3 * InodeField.WORDS + InodeField.SEQ,
  "of the names": AT.base + Head.NAMES,
  "of moved names": AT.base + Head.MOVED,
}
/** What it says after each store. */
const after = (...stores: readonly (readonly [address: number, now: number])[]) => {
  const words = new OpenWords()
  return stores.map(([address, now]) => words.stored(address, now))
}

describe.each(Object.entries(sequences))("a sequence word %s", (_, word) => {
  test("may be odd while somebody has the lock", () => {
    expect(after([LOCK, TAKEN], [word, 1], [word, 2], [LOCK, FREE])).toEqual(
      Array.from({ length: 4 }, () => undefined),
    )
  })
  test("that is odd when the lock is given back is told", () => {
    expect(after([LOCK, TAKEN], [word, 1], [LOCK, FREE]).at(-1)).toBe(word)
  })
  test("that becomes odd without the lock is told", () => {
    expect(after([word, 3])).toEqual([word])
  })
})
test.each([2, -2])("an undo list of %d is told once the lock is free", (count) => {
  expect(after([LOCK, TAKEN], [UNDO, count], [LOCK, FREE])).toEqual([undefined, undefined, UNDO])
})
