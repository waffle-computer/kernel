import { afterAll, expect, test } from "bun:test"
import { isSaved } from "../../../kernel/tables/disk.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { R, readRoot, readRoots } from "../../../store/disk/root.ts"
import { NUMBERS_LEFT_OUT } from "../../../store/disk/segment-log.ts"
import { SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { hasUnsaved, isAllKept } from "../../../store/disk/unsaved.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted, rescuedLater } from "../mounted.ts"
import { LAST, numberedLog } from "../numbered-log.ts"
import { put, valueOf } from "../one-value.ts"
import { isContents, isLog, isRoot, Recorder } from "../recorder.ts"
import { UnreadFile } from "../unread-file.ts"
import { expectPages, expectRemoved, expectSync, putPages } from "./checked.ts"

await chooseForFile(afterAll)

const SIZES = { inodes: 128, pages: 128 }
const open = (file: MemoryFile) => mounted(file, SIZES)
const FULL = -Errno.NOSPC

test("the last commit survives a power cut and the next change never counts as saved", () => {
  const file = new Recorder(numberedLog(LAST - 2))
  const { store, disk } = open(file)
  putPages(store, "/one", 1)
  expectSync(store)
  putPages(store, "/two", 2)
  expectSync(store)
  expect(disk.log.group).toBe(LAST)
  expect(isAllKept(store)).toBe(true)
  const end = file.steps.length - 1
  expectRemoved(store, "/one")
  for (let i = 0; i < 3; i++) {
    expectSync(store, FULL)
    expect(isSaved(store.w)).toBe(false)
    expect(isAllKept(store)).toBe(false)
    expect(hasUnsaved(store)).toBe(true)
  }
  expect(put(store, "/new", 3)).toBe(FULL)
  expect(file.steps.slice(end).flat().some(isLog)).toBe(false)
  expectPages(store, "/two", [2])
  const after = open(file.crashed(() => true))
  expectPages(after.store, "/one", [1])
  expectPages(after.store, "/two", [2])
  expect(after.disk.loss).toBeUndefined()
  expect(after.disk.volume.doubt).toBeUndefined()
  expectSync(after.store, FULL)
})

test("even a clean sync asks the disk after the last flush, including after a checkpoint", () => {
  const file = numberedLog(LAST - 1)
  const { disk, store } = open(file)
  putPages(store, "/last", 7)
  expectSync(store)
  disk.checkpointAt = 1
  while (disk.step());
  expect(disk.checkpoints).toBe(1)
  for (let i = 0; i < APART + 2; i++) disk.flushAhead()
  expect(readRoots(file).map((r) => [r[R.LOG_GROUP], r[R.LOG_SAVED]])).toEqual([
    [LAST, LAST],
    [LAST, LAST],
  ])
  expectSync(store, FULL)
  expectSync(store, FULL)
  const next = open(file)
  expect(next.disk.loss).toBeUndefined()
  expectPages(next.store, "/last", [7])
  expectSync(next.store, FULL)
  expect(put(next.store, "/last", 8)).toBe(FULL)
})

test("a buffered overwrite can be read but never replaces the saved bytes", () => {
  const file = numberedLog(LAST - 1)
  const { store, disk } = open(file)
  putPages(store, "/data", 1)
  const ticket = store.askSync()
  expect(disk.commit()).toBe(0)
  putPages(store, "/data", 2)
  disk.save()
  disk.answer(ticket)
  expect(store.waitSync(ticket)).toBe(0)
  expect(hasUnsaved(store)).toBe(true)
  expectSync(store, FULL)
  expectPages(store, "/data", [2])
  expectPages(open(file.crashed(() => true)).store, "/data", [1])
})

test("a block past the last possible group neither causes a loss warning nor needs clearing", () => {
  const file = new UnreadFile(numberedLog(LAST - 1))
  const { store, disk } = open(file)
  putPages(store, "/last", 1)
  expectSync(store)
  const { segment, at } = disk.log.place
  const block = segment * SEGMENT_BLOCKS + at / PAGE
  file.unread.set(block, Infinity)
  const next = open(file)
  expect(next.disk.volume.doubt).toBeUndefined()
  expect(next.disk.loss).toBeUndefined()
  expectSync(next.store, FULL)
  expect(file.unread.has(block)).toBe(true)
  expectPages(next.store, "/last", [1])
})

test("a skipped last group is cleared before its number is used for the final save", () => {
  const file = new Recorder(numberedLog(LAST - 2))
  const { store } = open(file)
  putPages(store, "/one", 1)
  expectSync(store)
  const from = file.steps.length - 1
  putPages(store, "/skipped", 2)
  expectSync(store)
  const left = file.after((step, write) => step < from || !isContents(write))
  const next = open(left)
  expect(next.disk.log.group).toBe(LAST - 1)
  expect(valueOf(next.store, "/skipped")).toBe(-Errno.NOENT)
  putPages(next.store, "/last", 3)
  expectSync(next.store)
  expectSync(next.store, FULL)
  const after = open(left.crashed(() => false))
  expect(after.disk.loss).toBeUndefined()
  expectPages(after.store, "/one", [1])
  expectPages(after.store, "/last", [3])
  expect(valueOf(after.store, "/skipped")).toBe(-Errno.NOENT)
})

/** The middle log entry never arrived. The one after it did. */
function gapEndingAt(seen: number): MemoryFile {
  const file = new Recorder(numberedLog(seen - 3))
  const { store } = open(file)
  putPages(store, "/one", 1)
  expectSync(store)
  putPages(store, "/missing", 2)
  expectSync(store)
  const missing = file.steps.length - 2
  putPages(store, "/later", 3)
  expectSync(store)
  return file.after((step, write) => step !== missing || !isLog(write))
}

test.each([LAST, LAST - NUMBERS_LEFT_OUT])(
  "a gap ending at %i keeps its evidence when there is no room for another group",
  (seen) => {
    const file = gapEndingAt(seen)
    for (let i = 0; i < 3; i++) {
      const { disk, store } = open(file)
      expect(disk.loss?.seen).toBe(seen)
      expectPages(store, "/one", [1])
      const before = disk.log.place
      const held = disk.ownSegments()
      expectRemoved(store, "/one")
      expectSync(store, FULL)
      expectSync(store, FULL)
      expect(disk.log.place).toEqual(before)
      expect(disk.ownSegments()).toEqual(held)
      const root = readRoot(file)!
      expect([root[R.LOST_AFTER], root[R.LOST_SEEN], root[R.LOG_SAVED]]).toEqual([
        seen - 2,
        seen,
        seen,
      ])
    }
    expectPages(rescuedLater(file, SIZES)!, "/later", [3])
  },
)

test("a full skip can leave exactly one group for a new log", () => {
  const file = gapEndingAt(LAST - NUMBERS_LEFT_OUT - 1)
  const { store, disk } = open(file)
  expect(put(store, "/new", 4)).toBe(PAGE)
  expectSync(store)
  expect(disk.log.group).toBe(LAST)
  expectSync(store, FULL)
  const after = open(file)
  expectPages(after.store, "/one", [1])
  expectPages(after.store, "/new", [4])
  expect(after.disk.loss?.seen).toBe(LAST - NUMBERS_LEFT_OUT - 1)
})

test("a reused segment can hold the last number even when the root that led to it is lost", () => {
  const first = new Recorder(gapEndingAt(LAST - NUMBERS_LEFT_OUT - 1))
  const trial = open(first)
  putPages(trial.store, "/trial", 4)
  expectSync(trial.store)
  expect(trial.disk.log.group).toBe(LAST)
  const left = first.after((_, write) => !isRoot(write))
  const { store, disk } = open(left)
  expect(disk.volume.hasGap).toBe(true)
  const before = disk.log.place
  expectRemoved(store, "/one")
  expectSync(store, FULL)
  expect(disk.log.place).toEqual(before)
  expect(checkDisk(store, disk)).toEqual([])
  expectPages(open(left).store, "/one", [1])
})

test("a segment the device cannot read needs the full double skip, even at the end", () => {
  const left = gapEndingAt(LAST - 2 * NUMBERS_LEFT_OUT)
  const trial = open(new MemoryFile(left))
  expectRemoved(trial.store, "/one")
  expectSync(trial.store)
  const file = new UnreadFile(left)
  file.unread.set(trial.disk.log.place.segment * SEGMENT_BLOCKS, Infinity)
  const { store, disk } = open(file)
  const held = disk.ownSegments()
  expectRemoved(store, "/one")
  expectSync(store, FULL)
  expect(file.refused).toBeGreaterThan(0)
  file.unread.clear()
  expectSync(store, FULL)
  expect(disk.ownSegments()).toEqual(held)
  expect(checkDisk(store, disk)).toEqual([])
  expectPages(open(file).store, "/one", [1])
})

test("empty syncs leave the first group for the first change", () => {
  const file = new MemoryFile()
  const { store, disk } = open(file)
  expect(disk.volume.isNew).toBe(true)
  expectSync(store)
  expectSync(store)
  expect(disk.log.group).toBe(0)
  putPages(store, "/first", 1)
  expectSync(store)
  expect(disk.log.group).toBe(1)
  const next = open(file)
  expectSync(next.store)
  expectPages(next.store, "/first", [1])
  expect(next.disk.volume.isNew).toBe(false)
  expect(next.disk.loss).toBeUndefined()
})
