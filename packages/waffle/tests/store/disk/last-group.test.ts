import { afterAll, expect, test } from "bun:test"
import { isSaved } from "../../../kernel/tables/disk.ts"
import { Errno, OpenFlag } from "../../../kernel/tables/files.ts"
import { USER } from "../../../kernel/tables/layout.ts"
import { FileState, Head, PAGE } from "../../../kernel/tables/store.ts"
import { isAllSaved } from "../../../kernel/page/own-disk.ts"
import { fileState, letGoOnceSaved, tellSeen } from "../../../store/disk/disk-hold.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { R, readRoot, readRoots } from "../../../store/disk/root.ts"
import { NUMBERS_LEFT_OUT } from "../../../store/disk/segment-log.ts"
import { SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { hasUnsaved, isAllKept } from "../../../store/disk/unsaved.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { type Day, liveDay, liveDayOf, LoopFile, synced } from "../disk-day.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted, rescuedLater } from "../mounted.ts"
import { LAST, numberedLog } from "../numbered-log.ts"
import { put, valueOf } from "../one-value.ts"
import type { Programs } from "../programs.ts"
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
  putPages(store, "/late", 3)
  for (let i = 0; i < 3; i++) {
    expectSync(store, FULL)
    expect(isSaved(store.w)).toBe(false)
    expect(isAllKept(store)).toBe(false)
    expect(hasUnsaved(store)).toBe(true)
  }
  expect(put(store, "/new", 3)).toBe(FULL)
  // Also no contents, which nothing would ever name.
  expect(file.steps.slice(end).flat()).toEqual([])
  expectPages(store, "/two", [2])
  const after = open(file.crashed(() => true))
  expectPages(after.store, "/one", [1])
  expectPages(after.store, "/two", [2])
  expect(after.disk.loss).toBeUndefined()
  expect(after.disk.volume.doubt).toBeUndefined()
  expectRemoved(after.store, "/one")
  expectSync(after.store, FULL)
})

test("what the last commit has is saved, also once a tree has it and after another start", () => {
  const file = numberedLog(LAST - 1)
  const last = open(file)
  const { disk } = last
  putPages(last.store, "/last", 7)
  expectSync(last.store)
  disk.checkpointAt = 1
  while (disk.step());
  expect(disk.checkpoints).toBe(1)
  for (let i = 0; i < APART + 2; i++) disk.flushAhead()
  expect(readRoots(file).map((r) => [r[R.LOG_GROUP], r[R.LOG_SAVED]])).toEqual([
    [LAST, LAST],
    [LAST, LAST],
  ])
  for (const { store, disk } of [last, open(file)]) {
    expect(disk.loss).toBeUndefined()
    expectPages(store, "/last", [7])
    // With nothing to save there is nothing that it could not do.
    expectSync(store)
    expect(isAllKept(store)).toBe(true)
    expect(put(store, "/last", 8)).toBe(PAGE)
    expectSync(store, FULL)
    expect(isAllKept(store)).toBe(false)
  }
  expectPages(open(file).store, "/last", [7])
})

/** The page ends, and waits until the disk Worker has nothing more to save. */
function* closed({ w, store, unsaved }: Day): Generator<number, void> {
  letGoOnceSaved(w)
  for (let i = 0; i < 1000 && fileState(w) !== FileState.CLOSED; i++) yield 1
  expect(fileState(w)).toBe(FileState.CLOSED)
  expect(isAllSaved(store)).toBe(true)
  expect(unsaved).toEqual([])
}

test("a page that has saved everything can close the volume, also after a sync", async () => {
  const file = new LoopFile(numberedLog(LAST - 1))
  await liveDay(file, function* (day) {
    expect(put(day.store, "/last", 1)).toBe(PAGE)
    expect(yield* synced(day)).toBe(0)
  })
  await liveDay(file, function* (day) {
    expect(yield* synced(day)).toBe(0)
    yield* closed(day)
  })
})

const EMPTIED = { name: "tmp", mode: 0o1777, owner: USER }
const MINUTE = 60_000
/** What a start has to free, and nobody waits for that. */
const OLD: Record<string, (store: Programs) => void> = {
  "a file in the old /tmp": (store) => putPages(store, "/tmp/old", 1),
  "a file that was deleted while it was open": (store) => {
    putPages(store, "/open", 1)
    expect(store.open("/open", OpenFlag.READ, 0)).toBeGreaterThan(0)
    expectRemoved(store, "/open")
  },
}
/** The last commit has this number, and the next start has something to free. */
function withOld(kind: string, group: number): LoopFile {
  const file = numberedLog(group - 1)
  const { store, disk } = open(file)
  expect(store.mkdir("/tmp", 0o777)).toBe(0)
  OLD[kind]!(store)
  expectSync(store)
  expect(disk.log.group).toBe(group)
  return new LoopFile(file)
}
/** How many of them are still on the disk. */
function oldIn(file: MemoryFile): number {
  const { store, disk } = open(file)
  return disk.volume.nameless.length + (valueOf(store, "/tmp/old") === 1 ? 1 : 0)
}
/** Nobody changes anything, and that is what the page and the programs hear. */
function* quiet(day: Day): Generator<number, void> {
  const full = Atomics.load(day.w, Head.FULL)
  for (let i = 0; i < 2; i++) {
    yield MINUTE
    expect(yield* synced(day)).toBe(0)
  }
  yield MINUTE
  expect(day.unsaved).toEqual([])
  expect(isAllKept(day.store)).toBe(true)
  expect(Atomics.load(day.w, Head.FULL)).toBe(full)
  yield* closed(day)
}
/** How many are left at the end of such a day. With more numbers the disk Worker has freed them by then. */
const LEFT = [
  { end: 5000, left: 0 },
  { end: LAST, left: 1 },
] as const
const ENDS = Object.keys(OLD).flatMap((kind) => LEFT.map((one) => ({ kind, ...one })))

test.each(ENDS)("$kind is nothing to save for a start at number $end", async (one) => {
  const file = withOld(one.kind, one.end)
  const day = mounted(file, SIZES, EMPTIED)
  await liveDayOf(day, file, function* (day) {
    tellSeen(day.w)
    yield* quiet(day)
  })
  expect(oldIn(file)).toBe(one.left)
})

test("the old /tmp is nothing to save either when this page has used the last number", async () => {
  const file = withOld("a file in the old /tmp", LAST - 1)
  const { store, disk } = mounted(file, SIZES, EMPTIED)
  await liveDayOf({ store, disk }, file, function* (day) {
    expect(put(day.store, "/last", 7)).toBe(PAGE)
    expect(yield* synced(day)).toBe(0)
    expect(disk.log.group).toBe(LAST)
    yield* quiet(day)
  })
  const after = open(file)
  expectPages(after.store, "/last", [7])
  expect(after.disk.volume.nameless).toHaveLength(1)
})

/** Programs could fill as many pages as the whole file has, and the browser gives it no more. */
function onFullDisk(file: LoopFile) {
  file.limit = file.getSize()
  return mounted(file, { ...SIZES, pages: file.limit / PAGE }, EMPTIED)
}
test.each(ENDS)("$kind is nothing to save on a full disk at number $end", async (one) => {
  const file = withOld(one.kind, one.end)
  await liveDayOf(onFullDisk(file), file, function* (day) {
    expect(Atomics.load(day.w, Head.FULL)).toBe(Errno.NOSPC)
    yield* quiet(day)
  })
  expect(oldIn(file)).toBe(one.left)
})

test.each(Object.keys(OLD))("%s makes no room without a number, so nobody asks for it", (kind) => {
  const { store } = onFullDisk(withOld(kind, LAST))
  expectSync(store)
  const asked = Atomics.load(store.w, Head.SYNC_WANT)
  expect(put(store, "/new", 3)).toBe(FULL)
  expect(Atomics.load(store.w, Head.SYNC_WANT)).toBe(asked)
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
  expect(next.disk.log.group).toBe(LAST)
  expectRemoved(next.store, "/one")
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
    // That somebody knows of it can't be saved either.
    const { disk, store } = open(file)
    disk.forgetLoss()
    expect(disk.loss).toBeUndefined()
    expectRemoved(store, "/one")
    expectSync(store, FULL)
    expect(open(file).disk.loss?.seen).toBe(seen)
    expectPages(rescuedLater(file, SIZES)!, "/later", [3])
  },
)

test("a full skip can leave exactly one group for a new log", () => {
  const file = gapEndingAt(LAST - NUMBERS_LEFT_OUT - 1)
  const { store, disk } = open(file)
  expect(put(store, "/new", 4)).toBe(PAGE)
  expectSync(store)
  expect(disk.log.group).toBe(LAST)
  expectRemoved(store, "/one")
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
