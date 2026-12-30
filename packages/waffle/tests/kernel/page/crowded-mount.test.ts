/**
 * A small cache with a file that is saved and more unsaved pages than leave room for it. All in one mount, with the disk's own answers:
 * a write that lacks room asks for so many pages, and only a disk that knows that question can say when they are free.
 */
import { afterAll, expect, test } from "bun:test"
import { Errno, OpenFlag } from "../../../kernel/tables/files.ts"
import { Head, PAGE } from "../../../kernel/tables/store.ts"
import { flushedReader } from "../../store/disk/reopens.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { mounted } from "../../store/mounted.ts"
import { sizeOf } from "../../store/one-value.ts"
import type { Programs } from "../../store/programs.ts"
import { checkDisk } from "../audit/disk.ts"
import { check } from "../audit/store.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"

const core = await chooseForFile(afterAll)
// In TypeScript such a read answers a part after so many waits.
const inRust = test.skipIf(core === Core.TYPESCRIPT)

const SIZES = { inodes: 64, pages: 64 }
/** The cache has no page 0. */
const USABLE = SIZES.pages - 1
/** With fewer free ones the disk lets pages go before it brings others. */
const FEW = SIZES.pages / 4
const [BIG, OTHER] = [40, 20] as const
/** Pages that a write leaves free: four for loads, four for others, and seven for a step of a write to a volume in memory. */
const LEFT_BY_BUSY = 15
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ

/** Each page has another value, so none can stand for another one. */
function contents(pages: number, first: number): Uint8Array {
  const bytes = new Uint8Array(pages * PAGE)
  for (let page = 0; page < pages; page++) bytes.fill(first + page, page * PAGE, (page + 1) * PAGE)
  return bytes
}
interface Asked {
  readonly wanted: number
  /** Free pages, and unsaved ones, when the write asks. */
  readonly left: number
  readonly dirty: number
  readonly dirtyAfter: number
}
function crowded() {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, SIZES)
  const { w } = store
  const { loader } = disk
  const dirty = (): number => w[Head.DIRTY_PAGE_COUNT]!
  const asked: Asked[] = []
  /** How many pages were free after each load. */
  const loads: number[] = []
  store.loader = {
    names: loader.names,
    load(ino, first, count) {
      if (loads.length > 1000) throw new Error(`still fetching page ${first}`)
      const errno = loader.load(ino, first, count)
      loads.push(w[Head.PAGES_LEFT]!)
      return errno
    },
    room(wanted) {
      const before = { wanted, left: w[Head.PAGES_LEFT]!, dirty: dirty() }
      const errno = loader.room!(wanted)
      asked.push({ ...before, dirtyAfter: dirty() })
      return errno
    },
  }
  const saves = () => ({
    commits: disk.commits,
    flushes: disk.flushes,
    synced: w[Head.SYNC_DONE],
  })
  return { store, disk, file, dirty, asked, loads, saves }
}
function write(store: Programs, path: string, bytes: Uint8Array): number {
  const handle = store.open(path, NEW, 0o644)
  expect(handle).toBeGreaterThan(0)
  expect(store.write(handle, bytes, 0)).toBe(bytes.length)
  return handle
}
/** One call reads all of it, and finds the end. */
function expectWhole(store: Programs, handle: number, bytes: Uint8Array): void {
  const into = new Uint8Array(bytes.length + 1)
  expect(store.read(handle, into, 0)).toBe(bytes.length)
  expect(Buffer.compare(into.subarray(0, bytes.length), bytes)).toBe(0)
}
/** Two saved files, and then `unsaved` pages of a third one in the same mount. */
function filled(unsaved: number) {
  const all = crowded()
  const { store } = all
  const [big, other, last] = [contents(BIG, 1), contents(OTHER, 101), contents(unsaved, 151)]
  const handle = write(store, "/big", big)
  expect(store.sync()).toBe(0)
  const beside = write(store, "/other", other)
  expect(store.sync()).toBe(0)
  all.asked.length = all.loads.length = 0
  const saved = all.saves()
  const unsavedFile = write(store, "/unsaved", last)
  /** Everything is as it was written, now and after a save, and what is on the disk before that has no trace of the last file. */
  const expectRight = (): void => {
    const before = flushedReader(SIZES)(all.file)
    expect(sizeOf(before, "/big")).toBe(big.length)
    expect(sizeOf(before, "/unsaved")).toBe(-Errno.NOENT)
    expect(check(store)).toEqual([])
    expectWhole(store, unsavedFile, last)
    expectWhole(store, beside, other)
    expect(store.sync()).toBe(0)
    expect(check(store)).toEqual([])
    expect(checkDisk(store, all.disk)).toEqual([])
    const after = flushedReader(SIZES)(all.file)
    const names = [
      ["/big", big],
      ["/other", other],
      ["/unsaved", last],
    ] as const
    for (const [path, bytes] of names) expectWhole(after, after.open(path, OpenFlag.READ, 0), bytes)
  }
  return { ...all, handle, big, saved, expectRight }
}

/** The second number is the most that one write leaves unsaved here. */
const MOST = USABLE - LEFT_BY_BUSY - 3
/** With one more the write asks once when nothing saved can make the room. The disk writes what is unsaved then, and these come after. */
const LAST_ASKED: Asked = { wanted: 20, left: 16, dirty: 44, dirtyAfter: 0 }
const AFTER_THAT = MOST + 1 - LAST_ASKED.dirty
inRust.each([28, MOST])(
  "one read gets a whole file that doesn't fit beside %p unsaved pages, and nothing is saved for that",
  (unsaved) => {
    const { store, disk, handle, big, dirty, asked, loads, saves, saved, expectRight } =
      filled(unsaved)
    // The write got its room from pages that are saved. So this is the pressure that it was to make.
    expect(asked.length).toBeGreaterThan(0)
    for (const { dirty, dirtyAfter } of asked) expect(dirtyAfter).toBe(dirty)
    expect(dirty()).toBe(unsaved)
    expect(unsaved + BIG).toBeGreaterThan(USABLE)
    expect(store.w[Head.PAGES_LEFT]!).toBeLessThanOrEqual(FEW)
    if (unsaved === MOST) expect(store.w[Head.PAGES_LEFT]).toBe(LEFT_BY_BUSY)
    const { evicted } = disk
    expectWhole(store, handle, big)
    // The pages came in turns, each time in the place of others.
    expect(loads.length).toBeGreaterThan(1)
    expect(Math.min(...loads)).toBeLessThan(LEFT_BY_BUSY)
    expect(disk.evicted - evicted).toBeGreaterThanOrEqual(unsaved + BIG - USABLE)
    expect(dirty()).toBe(unsaved)
    expect(saves()).toEqual(saved)
    expect(disk.isGathering).toBe(false)
    expectRight()
  },
)
inRust(
  "unsaved pages are written early only when no others can make the room, and a read after that still needs no save",
  () => {
    const { store, disk, handle, big, dirty, asked, loads, saves, saved, expectRight } = filled(
      MOST + 1,
    )
    for (const { wanted, left, dirty, dirtyAfter } of asked) {
      const others = USABLE - left - dirty
      expect(dirtyAfter).toBe(left + others < wanted ? 0 : dirty)
    }
    expect(asked.filter(({ dirtyAfter }) => dirtyAfter === 0)).toHaveLength(1)
    expect(asked.at(-1)).toEqual(LAST_ASKED)
    expect(dirty()).toBe(AFTER_THAT)
    // Their bytes are in the file, and no commit names them yet.
    expect(disk.isGathering).toBe(true)
    expect(saves()).toEqual(saved)
    const { length } = asked
    loads.length = 0
    expectWhole(store, handle, big)
    // The read had to bring pages, and has written none for that, not even without a save.
    expect(loads.length).toBeGreaterThan(0)
    expect(asked).toHaveLength(length)
    expect(dirty()).toBe(AFTER_THAT)
    expect(saves()).toEqual(saved)
    expect(disk.isGathering).toBe(true)
    expectRight()
  },
)
