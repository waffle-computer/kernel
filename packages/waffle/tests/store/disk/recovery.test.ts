import { expect, test } from "bun:test"
import { LAST_FILE } from "../../../kernel/tables/store.ts"
import { Clear, recoveryOf } from "../../../store/disk/loss.ts"
import { NUMBERS_LEFT_OUT, type Later } from "../../../store/disk/segment-log.ts"
import { Record } from "../../../store/log/records.ts"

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

test("a file of which only the removal is left behind a gap keeps its number", () => {
  const removed = 5000
  const words = new Int32Array([Record.DROP, removed])
  const behind = { groups: [{ number: group + 2, words }], segments: new Set<number>(), seen: 0 }
  const plan = recoveryOf({
    ...start,
    found: { ...found, hasGap: true, isCut: true, later: behind },
  })
  expect(plan.nextFile).toBe(removed + 1 + NUMBERS_LEFT_OUT)
})

test("a doubtful end without later commits leaves the last number available exactly once", () => {
  const nextFile = LAST_FILE - NUMBERS_LEFT_OUT
  const skip = (nextFile: number) => recoveryOf({ ...start, nextFile, unreadRoot: true }).nextFile
  expect(skip(nextFile)).toBe(LAST_FILE)
  expect(skip(nextFile + 1)).toBe(LAST_FILE + 1)
  expect(skip(LAST_FILE + 1)).toBe(LAST_FILE + 1)
})
