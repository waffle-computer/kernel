/** On a device that is full, what was in `/tmp` makes room also for the very first save of the next tab. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { USER } from "../../../kernel/tables/layout.ts"
import { LOG_FIRST } from "../../../store/disk/disk.ts"
import { ROOT_BLOCKS, SEGMENT_BLOCKS, Space } from "../../../store/disk/space.ts"
import {
  afterCut,
  fillUp,
  pagesOf,
  PIECE,
  put,
  setAside,
  setSomeAside,
  SIZES,
  SparseFile,
} from "../full-device.ts"
import type { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"
import { LAST, numberedLog } from "../numbered-log.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const EMPTIED = { name: "tmp", mode: 0o1777, owner: USER }
/** More than the reserve of a volume. */
const LARGE = 5 * PIECE
const OLD = 16
/** The log needs a block for each commit, also for one that frees something. Without anything set aside it has no other. */
const FOR_LOG = 16
/** The log clears the block behind a commit. */
const CLEARED = 1

const open = (file: MemoryFile): Mounted => mounted(file, SIZES, EMPTIED)
/** A tab that has saved so many files of half a MiB in `/tmp`, and one elsewhere. */
function withOld(file: SparseFile, count = OLD): Mounted {
  const mount = open(file)
  const { store, disk } = mount
  expect(store.mkdir("/tmp", 0o777)).toBe(0)
  expect(put(store, "/kept", 3, PIECE)).toBe(0)
  for (let i = 0; i < count; i++)
    expect(put(store, `/tmp/old${i}`, 1, PIECE) || store.sync()).toBe(0)
  while (disk.step());
  return mount
}
/** Blocks of nothing but zeros that `work` writes. */
function zerosWritten(file: SparseFile, work: () => void): number {
  const writes = spyOn(file, "write")
  work()
  const zeros = writes.mock.calls.filter(([from]) => from.every((byte) => byte === 0))
  writes.mockRestore()
  return zeros.reduce((sum, [from]) => sum + from.length / PAGE, 0)
}

const VOLUMES: Record<string, (file: SparseFile) => void> = {
  "nothing was ever set aside": (file) => {
    withOld(file)
    file.room = FOR_LOG
  },
  "other files have taken what was set aside": (file) => {
    const { store, disk } = withOld(file)
    setAside(disk)
    file.room = 0
    fillUp(store)
  },
}
test.each(Object.keys(VOLUMES))("the first save of a tab gets room from them when %s", (kind) => {
  const file = new SparseFile()
  VOLUMES[kind]!(file)
  const { store, disk } = open(file)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  expect(store.sync()).toBe(0)
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  const after = afterCut(file)
  expect([pagesOf(after, "/large", 5), pagesOf(after, "/kept", 3)]).toEqual([LARGE, PIECE])
})

test("a save that does not fit even then ends, also when one of them waits for another name of it", () => {
  const file = new SparseFile()
  const first = withOld(file, 1)
  expect(first.store.link("/tmp/old0", "/linked")).toBe(0)
  expect(first.store.sync()).toBe(0)
  file.room = FOR_LOG
  const { store, disk } = open(file)
  expect(store.unlink("/linked")).toBe(0)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  expect(store.sync()).toBe(-StoreErrno.NOSPC)
  expect(pagesOf(afterCut(file), "/linked", 1)).toBe(PIECE)
  expect(store.unlink("/large") || store.sync()).toBe(0)
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  const after = afterCut(file)
  expect([pagesOf(after, "/linked", 1), pagesOf(after, "/kept", 3)]).toEqual([-1, PIECE])
})
test("a save that takes the last number of the log to make room is refused, and harms nothing", () => {
  const before = withOld(new SparseFile()).disk.log.group
  const file = new SparseFile(numberedLog(LAST - 1 - before))
  withOld(file)
  file.room = FOR_LOG
  const { store, disk } = open(file)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  for (let i = 0; i < 3; i++) {
    expect(store.sync()).toBe(-StoreErrno.NOSPC)
    expect(disk.log.group).toBe(LAST)
  }
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  const after = open(file.crashed(() => false))
  expect(after.disk.loss).toBeUndefined()
  expect([pagesOf(after.store, "/large", 5), pagesOf(after.store, "/kept", 3)]).toEqual([-1, PIECE])
})
test("a device that has room is asked only for what is not known to be there", () => {
  const file = new SparseFile()
  setAside(withOld(file).disk)
  const { store } = open(file)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  expect(zerosWritten(file, () => expect(store.sync()).toBe(0))).toBe(CLEARED)
})
// Some fit into one segment, and some fill two or more.
test.each([1, 255, 256, 511, LARGE])(
  "a save of %d blocks writes as many zeros, and a few for the log, when none of them is known to be there",
  (pages) => {
    const file = new SparseFile()
    withOld(file)
    const { store } = open(file)
    expect(put(store, "/large", 5, pages)).toBe(0)
    const zeros = zerosWritten(file, () => expect(store.sync()).toBe(0))
    expect(zeros).toBe(pages + LOG_FIRST)
  },
)
test("and only those that are missing when some are", () => {
  const file = new SparseFile()
  const first = withOld(file)
  // Contents may have two of these, because the log and what is kept back for it need four.
  while (first.disk.space.marked.size < 6) setSomeAside(first.disk)
  const { store } = open(file)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  const zeros = zerosWritten(file, () => expect(store.sync()).toBe(0))
  expect(zeros).toBe(LARGE - 2 * SEGMENT_BLOCKS + CLEARED)
})
test("none of them goes over a block that is in use and may have no place", () => {
  const file = new SparseFile()
  const space = new Space(file)
  // As a mount finds one that only commits after a gap name.
  const block = ROOT_BLOCKS + 3
  const contents = new Uint8Array(PAGE).fill(5)
  file.write(contents, { at: block * PAGE })
  expect(space.keep(block)).toBe(true)
  space.fit([block])
  expect(space.secure(LARGE)).toBe(true)
  const found = new Uint8Array(PAGE)
  file.read(found, { at: block * PAGE })
  expect(found).toEqual(contents)
})
test("and not at all when there is nothing that could make room", () => {
  const file = new SparseFile()
  const first = mounted(file, SIZES)
  expect(put(first.store, "/kept", 3, PIECE) || first.store.sync()).toBe(0)
  const { store } = open(file)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  expect(zerosWritten(file, () => expect(store.sync()).toBe(0))).toBe(CLEARED)
})
test("flushes that are made ahead of the first save write none of them, and the save still does", () => {
  const file = new SparseFile()
  withOld(file)
  const { store, disk } = open(file)
  while (disk.step());
  let flushes = 0
  const early = zerosWritten(file, () => {
    for (; disk.isUnsettled; flushes++) disk.flushAhead()
  })
  expect(flushes).toBeGreaterThan(0)
  expect(early).toBe(0)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  const zeros = zerosWritten(file, () => expect(store.sync()).toBe(0))
  expect(zeros).toBe(LARGE + LOG_FIRST - CLEARED)
})
test("the last save does not ask, because a page waits for it", () => {
  const file = new SparseFile()
  withOld(file)
  const { store, disk } = open(file)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  expect(zerosWritten(file, () => disk.save(true, true))).toBe(CLEARED)
  expect(disk.isRefused).toBe(false)
  expect(pagesOf(afterCut(file), "/large", 5)).toBe(LARGE)
})
test("a file whose contents were refused is not saved with what old folders give back", () => {
  const file = new SparseFile()
  withOld(file)
  const { store, disk } = open(file)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  const write = file.write.bind(file)
  const refusing = spyOn(file, "write").mockImplementation((from, options) => {
    if (from[0] === 5) throw new DOMException("no space left", "QuotaExceededError")
    return write(from, options)
  })
  for (let i = 0; i < 3; i++) {
    expect(store.sync()).toBe(-StoreErrno.NOSPC)
    expect(pagesOf(afterCut(file), "/large", 5)).toBe(-1)
  }
  refusing.mockRestore()
  expect(store.sync()).toBe(0)
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  expect(pagesOf(afterCut(file), "/large", 5)).toBe(LARGE)
})

/** A device that writes what fits before it says that it is full, as real ones do. */
class FillingFile extends SparseFile {
  /** It is full after so many more blocks of zeros. */
  zeros = Infinity
  onFull: () => void = () => {}
  override write(from: Uint8Array, { at }: { at: number }): number {
    let count = 0
    for (let i = 0; i < from.length; i += PAGE) {
      const block = from.subarray(i, i + PAGE)
      const isZero = block.every((byte) => byte === 0)
      if (isZero && this.zeros-- === 0) {
        this.room = 0
        this.onFull()
      }
      count += super.write(block, { at: at + i })
    }
    return count
  }
}
/** What is in every block that something needs. The two root records are not among them, because each save may write one. */
function neededBy(file: SparseFile, { disk }: Mounted): Map<number, Uint8Array> {
  const { space, log } = disk
  const { segment, at } = log.place
  const needed = new Map<number, Uint8Array>()
  for (let block = ROOT_BLOCKS; block < space.segments * SEGMENT_BLOCKS; block++) {
    const inLog = block - segment * SEGMENT_BLOCKS
    const isInLog = inLog >= 0 && inLog < at / PAGE
    if (!isInLog && !space.isUsed(block)) continue
    const bytes = new Uint8Array(PAGE)
    file.read(bytes, { at: block * PAGE })
    needed.set(block, bytes)
  }
  return needed
}

// The log needs one for the commit that takes the old files away, and one for the save.
test.each([2, 3, LOG_FIRST - 1, LOG_FIRST, 100, LARGE - 1, LARGE + LOG_FIRST - 1])(
  "old files make room for a save also when the zeros take the last %d blocks of the device",
  (room) => {
    const file = new FillingFile()
    withOld(file)
    const { store, disk } = open(file)
    file.room = room
    expect(put(store, "/large", 5, LARGE)).toBe(0)
    expect(store.sync()).toBe(0)
    expect(file.refused.length).toBeGreaterThan(0)
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    const after = afterCut(file)
    expect([pagesOf(after, "/large", 5), pagesOf(after, "/kept", 3)]).toEqual([LARGE, PIECE])
  },
)

const ALL_ZEROS = LOG_FIRST + LARGE
const REFUSED_AT = { first: CLEARED, middle: ALL_ZEROS / 2, last: ALL_ZEROS - 1 }
test.each(Object.entries(REFUSED_AT))(
  "when the device refuses the %s of the zeros and old files are too few, the save is refused, and nothing else changes",
  (_, zeros) => {
    const file = new FillingFile()
    withOld(file, 1)
    const mount = open(file)
    const { store, disk } = mount
    const before = neededBy(file, mount)
    expect(before.size).toBeGreaterThan(2 * PIECE)
    let then: typeof before | undefined
    file.onFull = () => (then = neededBy(file, mount))
    file.zeros = zeros
    expect(put(store, "/large", 5, LARGE)).toBe(0)
    expect(store.sync()).toBe(-StoreErrno.NOSPC)
    expect(then).toEqual(before)
    const after = open(file.crashed(() => false))
    expect(check(after.store).concat(checkDisk(after.store, after.disk))).toEqual([])
    expect(pagesOf(after.store, "/large", 5)).toBe(-1)
    expect(pagesOf(after.store, "/kept", 3)).toBe(PIECE)
    file.room = Infinity
    expect(store.sync()).toBe(0)
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    expect(pagesOf(afterCut(file), "/large", 5)).toBe(LARGE)
  },
)
