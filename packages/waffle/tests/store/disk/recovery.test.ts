import { expect, test } from "bun:test"
import { FileType } from "../../../kernel/tables/files.ts"
import { LAST_FILE, NO_CUT } from "../../../kernel/tables/store.ts"
import { Clear, recoveryOf } from "../../../store/disk/loss.ts"
import { NUMBERS_LEFT_OUT, type Later } from "../../../store/disk/segment-log.ts"
import { Record, Saved, TYPE_SHIFT } from "../../../store/log/records.ts"

const group = 7
const here = { group, segment: 1, at: 0, sum: 0 }
const later: Later = { groups: [], segments: new Set(), seen: 0 }
const found = {
  here,
  later,
  leftOut: undefined,
  unsure: [],
  hasGap: false,
  isHurt: false,
  isCut: false,
}
const beforeLast = new Int32Array([10, 0])
const latest = new Int32Array([20, 0])
const nextFile = 12
const after = nextFile + NUMBERS_LEFT_OUT
const start = {
  found,
  saved: group,
  seen: 0,
  part: 0,
  known: undefined,
  unreadRoot: false,
  hasUnread: false,
  beforeLast,
  latest,
  nextFile,
}
const skipped = { ...found, leftOut: { number: group + 1, words: new Int32Array() } }
const chunk = { ...found, later: { ...later, seen: group + 1 } }
const unread = { ...found, unsure: [12] }
const { ON_REPEAT, AFTER_CLAIM, NEVER } = Clear

// Evidence, when to clear, group both records must confirm, next file number, doubt and loss.
test.each([
  ["ordinary end", start, ON_REPEAT, 0, nextFile, undefined, undefined],
  ["one unreadable root", { ...start, unreadRoot: true }, AFTER_CLAIM, 0, after, latest, undefined],
  ["unreadable log", { ...start, found: unread }, ON_REPEAT, 0, after, latest, undefined],
  [
    "unreadable contents before a skipped commit",
    { ...start, found: skipped, hasUnread: true },
    AFTER_CLAIM,
    group,
    after,
    beforeLast,
    undefined,
  ],
  [
    "unreadable contents that the writer can check again",
    { ...start, hasUnread: true },
    ON_REPEAT,
    0,
    nextFile,
    undefined,
    undefined,
  ],
  ["skipped commit", { ...start, found: skipped }, AFTER_CLAIM, group, after, undefined, undefined],
  [
    "unfinished commit",
    { ...start, found: chunk },
    AFTER_CLAIM,
    group,
    nextFile,
    undefined,
    undefined,
  ],
  [
    "unreadable root and retained contents",
    { ...start, unreadRoot: true, hasUnread: true },
    AFTER_CLAIM,
    0,
    after,
    beforeLast,
    undefined,
  ],
  [
    "unreadable log and retained contents",
    { ...start, found: unread, hasUnread: true },
    ON_REPEAT,
    0,
    after,
    beforeLast,
    undefined,
  ],
  [
    "a later gap",
    { ...start, found: { ...found, hasGap: true, isCut: true }, saved: group + 1 },
    NEVER,
    0,
    after,
    undefined,
    latest,
  ],
  [
    "missing contents before a skipped commit",
    { ...start, found: { ...skipped, hasGap: true, isHurt: true } },
    NEVER,
    0,
    after,
    undefined,
    beforeLast,
  ],
] as const)("recovery after %s", (_, evidence, clear, confirm, number, doubt, since) => {
  const plan = recoveryOf(evidence)
  expect([plan.clear, plan.confirm, plan.nextFile, plan.doubt, plan.loss?.since]).toEqual([
    clear,
    confirm,
    number,
    doubt,
    since,
  ])
})

test("a torn record proves one missing commit and a previous loss stays until acknowledged", () => {
  const known = { place: here, seen: group, since: beforeLast, later }
  const plan = recoveryOf({
    ...start,
    found: { ...found, hasGap: true, isCut: true },
    known,
    part: group + 10,
  })
  expect(plan.highest).toBe(group + 1)
  expect(plan.loss).toBe(known)
})

const LAST_TOLD = 5000
const folder = new Int32Array(Saved.PARENT + 1)
folder[Saved.MODE] = (FileType.DIR << TYPE_SHIFT) | 0o755
folder[Saved.NLINK] = 1
folder[Saved.PARENT] = LAST_TOLD
const text = Int32Array.from(folder)
text[Saved.MODE] = (FileType.FILE << TYPE_SHIFT) | 0o644
const inode = (words: Int32Array): readonly number[] =>
  [Record.INODE, 2, NO_CUT, words.length].concat(Array.from(words))

test.each([
  ["its removal", [Record.DROP, LAST_TOLD], LAST_TOLD + 1],
  ["a folder in it", inode(folder), LAST_TOLD + 1],
  // The same word of a file is a time.
  ["no number, but a time that looks like one", inode(text), nextFile],
] as const)("numbers behind a gap when all that is left of a file is %s", (_, record, next) => {
  const words = Int32Array.from(record)
  const behind = { groups: [{ number: group + 2, words }], segments: new Set<number>(), seen: 0 }
  const plan = recoveryOf({
    ...start,
    found: { ...found, hasGap: true, isCut: true, later: behind },
  })
  expect(plan.nextFile).toBe(next + NUMBERS_LEFT_OUT)
})

test("a doubtful end without later commits leaves the last number available exactly once", () => {
  const nextFile = LAST_FILE - NUMBERS_LEFT_OUT
  const skip = (nextFile: number) => recoveryOf({ ...start, nextFile, unreadRoot: true }).nextFile
  expect(skip(nextFile)).toBe(LAST_FILE)
  expect(skip(nextFile + 1)).toBe(LAST_FILE + 1)
  expect(skip(LAST_FILE + 1)).toBe(LAST_FILE + 1)
})
