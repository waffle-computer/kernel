/** On a device that is full, what was in `/tmp` makes room also for the very first save of the next tab. */
import { expect, spyOn, test } from "bun:test"
import { check, checkDisk, PAGE, ROOT_INO, StoreErrno, USER } from "../../kernel/core.ts"
import {
  afterCut,
  fillUp,
  pagesOf,
  PIECE,
  put,
  setAside,
  SIZES,
  SparseFile,
} from "../full-device.ts"
import { type Mounted, mounted } from "../mounted.ts"

const EMPTIED = { name: "tmp", mode: 0o1777, owner: USER }
/** More than the reserve of a volume. */
const LARGE = 5 * PIECE
const OLD = 16
/** The log needs a block for each commit, also for one that frees something. Without anything set aside it has no other. */
const FOR_LOG = 16
/** The log clears the block behind a commit. */
const CLEARED = 1

const open = (file: SparseFile): Mounted => mounted(file, SIZES, EMPTIED)
/** A tab that has saved so many files of half a MiB in `/tmp`, and one elsewhere. */
function withOld(file: SparseFile, count = OLD): Mounted {
  const mount = open(file)
  const { store, disk } = mount
  expect(store.mkdir(ROOT_INO, "/tmp", 0o777)).toBe(0)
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
  expect(first.store.link(ROOT_INO, "/tmp/old0", ROOT_INO, "/linked")).toBe(0)
  expect(first.store.sync()).toBe(0)
  file.room = FOR_LOG
  const { store, disk } = open(file)
  expect(store.unlink(ROOT_INO, "/linked")).toBe(0)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  expect(store.sync()).toBe(-StoreErrno.NOSPC)
  expect(pagesOf(afterCut(file), "/linked", 1)).toBe(PIECE)
  expect(store.unlink(ROOT_INO, "/large") || store.sync()).toBe(0)
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  const after = afterCut(file)
  expect([pagesOf(after, "/linked", 1), pagesOf(after, "/kept", 3)]).toEqual([-1, PIECE])
})
test("a device that has room is asked only for what is not known to be there", () => {
  const file = new SparseFile()
  setAside(withOld(file).disk)
  const { store } = open(file)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  expect(zerosWritten(file, () => expect(store.sync()).toBe(0))).toBe(CLEARED)
})
test("and not at all when there is nothing that could make room", () => {
  const file = new SparseFile()
  const first = mounted(file, SIZES)
  expect(put(first.store, "/kept", 3, PIECE) || first.store.sync()).toBe(0)
  const { store } = open(file)
  expect(put(store, "/large", 5, LARGE)).toBe(0)
  expect(zerosWritten(file, () => expect(store.sync()).toBe(0))).toBe(CLEARED)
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
