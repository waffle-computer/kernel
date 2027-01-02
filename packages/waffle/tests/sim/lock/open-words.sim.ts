/** The rule for a free lock looks at the memory, so it finds a word that somebody else has left open, however that one stored it. */
import { describe, expect, test } from "bun:test"
import { Head, InodeField } from "../../../kernel/tables/store.ts"
import { leftOpen } from "./open-words.ts"
import { AT, formatTables, storeWords, TABLES_BYTES } from "./tables.ts"
import { LOCK } from "./watch.ts"

const TAKEN = 1
const FREE = 0
const LAST_INODE = 3
const sequenceOf = (row: number): number => AT.inode + row * InodeField.WORDS + InodeField.SEQ
const sequences = {
  "of an inode": sequenceOf(LAST_INODE),
  "of a new inode that was put back": sequenceOf(LAST_INODE + 1),
  "of the names": Head.NAMES,
  "of moved names": Head.MOVED,
}

/** Tables in which nobody does anything, and what the rule says of a word that has just changed there. */
class Tables {
  private readonly memory = new SharedArrayBuffer(TABLES_BYTES)
  private readonly all = new Int32Array(this.memory)
  readonly store = storeWords(this.memory)
  constructor() {
    formatTables(this.memory)
    this.store[Head.INODE_HIGH] = LAST_INODE + 1
  }
  wrongAfter(word: number, now: number): number | undefined {
    const old = this.store[word]!
    this.store[word] = now
    const wrong = leftOpen(AT.base + word, old, (address) => this.all[address]!)
    return wrong === undefined ? undefined : wrong - AT.base
  }
}

test("the lock is where the rule looks for it", () => {
  expect(LOCK).toBe(AT.base + Head.LOCK)
})
describe.each(Object.entries(sequences))("a sequence word %s", (_, word) => {
  test("may be odd while somebody has the lock", () => {
    const tables = new Tables()
    expect(tables.wrongAfter(Head.LOCK, TAKEN)).toBeUndefined()
    expect(tables.wrongAfter(word, 1)).toBeUndefined()
    expect(tables.wrongAfter(word, 2)).toBeUndefined()
    expect(tables.wrongAfter(Head.LOCK, FREE)).toBeUndefined()
  })
  test("that nobody has told of is found when the lock becomes free, and when it is taken", () => {
    const tables = new Tables()
    tables.wrongAfter(Head.LOCK, TAKEN)
    tables.store[word] = 1
    expect(tables.wrongAfter(Head.LOCK, FREE)).toBe(word)
    expect(tables.wrongAfter(Head.LOCK, TAKEN)).toBe(word)
  })
  test("that stays odd is no fault while the lock goes from one to another", () => {
    const tables = new Tables()
    tables.wrongAfter(Head.LOCK, TAKEN)
    tables.store[word] = 1
    expect(tables.wrongAfter(Head.LOCK, TAKEN + 1)).toBeUndefined()
  })
  test("that becomes odd without the lock is found at once", () => {
    expect(new Tables().wrongAfter(word, 1)).toBe(word)
  })
})
test.each([2, -2])("an undo list of %d is found once the lock is free", (count) => {
  const tables = new Tables()
  tables.wrongAfter(Head.LOCK, TAKEN)
  expect(tables.wrongAfter(Head.UNDO, count)).toBeUndefined()
  expect(tables.wrongAfter(Head.LOCK, FREE)).toBe(Head.UNDO)
})
