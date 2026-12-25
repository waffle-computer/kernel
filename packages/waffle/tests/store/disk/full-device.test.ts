import { expect, spyOn, test } from "bun:test"
import {
  check,
  checkDisk,
  OpenFlag,
  PAGE,
  ROOT_INO,
  type Room,
  RoomKind,
  StoreErrno as Errno,
  type SharedStore,
  type StoreSizes as Sizes,
} from "../../kernel/core.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { ASIDE, SEGMENT, SEGMENT_BLOCKS, SegmentUse } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"

/** A device that is full itself. It says so only when something is written where the file has nothing yet, not when the file gets longer. */

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 1024 }
const HANG_MS = 60_000

class SparseFile extends MemoryFile {
  /** So many more blocks the device has. */
  room = Infinity
  private readonly there = new Set<number>()
  /** Blocks that have a place on the device. */
  get placed(): number {
    return this.there.size
  }
  override write(from: Uint8Array, options: { at: number }): number {
    const blocks: number[] = []
    for (let i = Math.floor(options.at / PAGE); i * PAGE < options.at + from.length; i++)
      if (!this.there.has(i)) blocks.push(i)
    if (blocks.length > this.room) throw new DOMException("no space left", "QuotaExceededError")
    this.room -= blocks.length
    for (const block of blocks) this.there.add(block)
    return super.write(from, options)
  }
  override truncate(size: number): void {
    super.truncate(size)
    for (const block of this.there)
      if (block * PAGE >= size && this.there.delete(block)) this.room++
  }
}

function put(store: SharedStore, path: string, value: number, pages: number): number {
  const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.TRUNC | OpenFlag.WRITE, 0o644)
  if (h < 0) return h
  const page = new Uint8Array(PAGE).fill(value)
  let result = 0
  for (let i = 0; i < pages && result >= 0; i++) result = store.write(h, page, i * PAGE)
  store.close(h)
  return Math.min(result, 0)
}
/** How many pages of this value the file has, or -1 without it. */
function pagesOf(store: SharedStore, path: string, value: number): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return -1
  const page = new Uint8Array(PAGE)
  let count = 0
  while (store.read(h, page, count * PAGE) === PAGE && page.every((byte) => byte === value)) count++
  store.close(h)
  return count
}
const PIECE = 128
const OLD = 16
/** What the disk Worker does while nobody waits. */
function setAside(disk: SharedDisk): void {
  while (disk.lacksAside)
    if (disk.needsRoomAside) disk.growForAside()
    else disk.setAside()
}
/** 8 MiB in files of half a MiB, all saved, and some time after that. */
function filled(file: MemoryFile): Mounted {
  const mount = mounted(file, SIZES)
  for (let i = 0; i < OLD; i++) {
    expect(put(mount.store, `/old${i}`, 1 + i, PIECE)).toBe(0)
    expect(mount.store.sync()).toBe(0)
  }
  while (mount.disk.step());
  setAside(mount.disk)
  return mount
}
const afterCut = (file: MemoryFile): SharedStore =>
  mounted(
    file.crashed(() => false),
    SIZES,
  ).store
const numbers = (count: number): number[] => Array.from({ length: count }, (_, i) => i)
function deleteOld(store: SharedStore, count: number): void {
  for (let i = 0; i < count; i++) expect(store.unlink(ROOT_INO, `/old${i}`)).toBe(0)
}
const oldIn = (store: SharedStore): number[] =>
  numbers(OLD).map((i) => pagesOf(store, `/old${i}`, 1 + i))
const without = (count: number): number[] => numbers(OLD).map((i) => (i < count ? -1 : PIECE))
const zeros = (from: Uint8Array): boolean => from.every((byte) => byte === 0)
/** Bytes of zeros that `work` writes. No file here has any. */
function zerosWritten(file: MemoryFile, work: () => void): number {
  const writes = spyOn(file, "write")
  work()
  const count = writes.mock.calls.reduce((sum, [from]) => sum + (zeros(from) ? from.length : 0), 0)
  writes.mockRestore()
  return count
}

test(
  "files can be deleted on a device that is full",
  () => {
    const file = new SparseFile()
    const { store, disk } = filled(file)
    file.room = 0
    for (let i = 0; i < 8; i++) {
      expect(store.unlink(ROOT_INO, `/old${i}`)).toBe(0)
      expect(store.sync()).toBe(0)
    }
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    expect(oldIn(afterCut(file))).toEqual(without(8))
  },
  HANG_MS,
)

test(
  "the same right after the volume was opened again",
  () => {
    const file = new SparseFile()
    filled(file)
    file.room = 0
    const { store, disk } = mounted(file, SIZES)
    deleteOld(store, 8)
    expect(store.sync()).toBe(0)
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    expect(oldIn(afterCut(file))).toEqual(without(8))
  },
  HANG_MS,
)

test(
  "what was deleted makes room for something new",
  () => {
    const file = new SparseFile()
    const { store, disk } = filled(file)
    file.room = 0
    deleteOld(store, 8)
    expect(store.sync()).toBe(0)
    for (let i = 0; i < 4; i++) {
      expect(put(store, `/new${i}`, 50 + i, PIECE)).toBe(0)
      expect(store.sync()).toBe(0)
    }
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    const after = afterCut(file)
    for (let i = 0; i < 4; i++) expect(pagesOf(after, `/new${i}`, 50 + i)).toBe(PIECE)
  },
  HANG_MS,
)

/** Files of half a MiB until one does not fit any more, which is the last one. */
function fillUp(store: SharedStore): number {
  let errno = 0
  let count = 0
  for (; errno === 0 && count < 200; count++)
    errno = put(store, `/new${count}`, 50, PIECE) || store.sync()
  expect(errno).toBe(-Errno.NOSPC)
  return count - 1
}
const nextTab = (file: SparseFile): Mounted => mounted(file, SIZES)
const TABS: Record<string, (first: Mounted, file: SparseFile) => Mounted> = {
  "the same tab": (first) => first,
  "the next tab": (_, file) => nextTab(file),
  "the next tab, which has had time to look": (_, file) => {
    const next = nextTab(file)
    expect(put(next.store, "/a", 1, 1) || next.store.sync()).toBe(0)
    setAside(next.disk)
    return next
  },
}
test.each(Object.keys(TABS))(
  "deleting makes room while something waits that does not fit, in %s",
  (tab) => {
    const file = new SparseFile()
    const { store, disk } = TABS[tab]!(filled(file), file)
    file.room = 0
    expect(fillUp(store)).toBeGreaterThan(8)
    deleteOld(store, 8)
    expect(store.sync()).toBe(0)
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    expect(oldIn(afterCut(file))).toEqual(without(8))
  },
  HANG_MS,
)

test.each([0, 1, 300])(
  "what programs may still write once a device is known to be full is saved, also when %i more blocks fit by then",
  (more) => {
    const file = new SparseFile()
    filled(file)
    file.room = 0
    let checked = 0
    for (let count = 0; count < 200; count++) {
      const { store, disk } = nextTab(file)
      if ((put(store, `/new${count}`, 50, PIECE) || store.sync()) !== 0) break
      // The first one may show that the device is full. The memory is free again after it, so all of the second waits for one save.
      for (let i = 0; i < 2; i++) {
        const isKnown = disk.space.isDeviceFull
        const isTaken = put(store, "/large", 40, SIZES.pages - 2 * PIECE) === 0
        file.room = more
        const errno = store.sync()
        if (isKnown && isTaken) expect([count, errno]).toEqual([count, 0])
        if (isKnown && isTaken) checked++
        store.unlink(ROOT_INO, "/large")
        expect(store.sync()).toBe(0)
        file.room = 0
      }
    }
    expect(checked).toBeGreaterThan(8)
  },
  HANG_MS,
)

test.each(["the same tab", "the next tab, which has had time to look"])(
  "what was set aside stays when programs have used some of it and there is no room for more, in %s",
  (tab) => {
    const file = new SparseFile()
    const { store, disk } = TABS[tab]!(filled(file), file)
    for (let i = 0; i < 28; i++) expect(put(store, `/more${i}`, 40, PIECE) || store.sync()).toBe(0)
    // These went to the end of the file, so there is something at its end now that could be given back.
    for (let i = 18; i < 22; i++) expect(store.unlink(ROOT_INO, `/more${i}`)).toBe(0)
    for (let i = 0; i < 5; i++)
      expect(store.chmod(ROOT_INO, "/old0", 0o600 + i) || store.sync()).toBe(0)
    expect(disk.lacksAside).toBe(true)
    expect(disk.space.useOf(disk.space.segments - 1)).toBe(SegmentUse.EMPTY)
    file.room = 0
    const { placed } = file
    setAside(disk)
    expect(file.placed).toBe(placed)
    // Whatever the file gives back now, somebody else on this device takes it.
    file.room = 0
    expect(fillUp(store)).toBeGreaterThan(8)
    deleteOld(store, 8)
    expect(store.sync()).toBe(0)
    expect(oldIn(afterCut(file))).toEqual(without(8))
  },
  HANG_MS,
)

test(
  "once the device has room again, everything goes on as before",
  () => {
    const file = new SparseFile()
    const { store, disk } = filled(file)
    file.room = 0
    let count = 0
    while (put(store, `/new${count}`, 50, PIECE) === 0 && store.sync() === 0) count++
    expect(count).toBeGreaterThan(0)
    file.room = Infinity
    // As the disk Worker does it by itself from time to time. A program asks for that only when something has changed.
    expect(disk.commit()).toBe(0)
    for (let i = 0; i < 64; i++) {
      expect(put(store, `/later${i}`, 60, PIECE)).toBe(0)
      expect(store.sync()).toBe(0)
    }
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    expect(oldIn(afterCut(file))).toEqual(without(0))
  },
  HANG_MS,
)

test(
  "a full device still takes small changes, however many",
  () => {
    const file = new SparseFile()
    const { store, disk } = filled(file)
    file.room = 0
    // The last one may have a name already, or none.
    store.unlink(ROOT_INO, `/new${fillUp(store)}`)
    expect(store.sync()).toBe(0)
    // Each takes a block of the log at least, and that is more than two segments of it.
    for (let i = 0; i < 3 * SEGMENT_BLOCKS; i++) {
      expect(store.chmod(ROOT_INO, "/old0", 0o600 + (i % 64)) || store.sync()).toBe(0)
      disk.step()
    }
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  },
  HANG_MS,
)

test("whoever only reads sets nothing aside, and nobody does before the first save", () => {
  const file = new SparseFile()
  const { store, disk } = mounted(file, SIZES)
  expect(disk.lacksAside).toBe(false)
  expect(put(store, "/a", 1, 1)).toBe(0)
  expect(disk.lacksAside).toBe(false)
  expect(store.sync()).toBe(0)
  expect(disk.lacksAside).toBe(true)
  const next = mounted(file, SIZES)
  expect(pagesOf(next.store, "/a", 1)).toBe(1)
  expect(next.store.sync()).toBe(0)
  while (next.disk.step());
  expect(next.disk.lacksAside).toBe(false)
})

test(
  "it is written once, and not again by the next tab",
  () => {
    const file = new SparseFile()
    const first = mounted(file, SIZES)
    expect(put(first.store, "/a", 1, 1) || first.store.sync()).toBe(0)
    const size = zerosWritten(file, () => setAside(first.disk))
    expect(size).toBeGreaterThan(ASIDE * SEGMENT)
    expect(size).toBeLessThan((ASIDE + 5) * SEGMENT)
    const { store, disk } = mounted(file, SIZES)
    expect(put(store, "/a", 2, 1) || store.sync()).toBe(0)
    expect(disk.lacksAside).toBe(true)
    expect(zerosWritten(file, () => setAside(disk))).toBe(0)
    expect(disk.lacksAside).toBe(false)
  },
  HANG_MS,
)

test(
  "a volume that grows does not write everything twice",
  () => {
    const file = new SparseFile()
    const { store, disk } = filled(file)
    const written = zerosWritten(file, () => {
      for (let i = 0; i < 128; i++) {
        expect(put(store, `/new${i}`, 50, PIECE)).toBe(0)
        expect(store.sync()).toBe(0)
        if (disk.isTight) disk.growAhead()
        expect(disk.isTight).toBe(false)
        while (disk.step());
        setAside(disk)
      }
    })
    expect(file.getSize()).toBeGreaterThan(64 * SEGMENT)
    expect(written).toBeLessThan(4 * SEGMENT)
  },
  HANG_MS,
)

test("a longer log takes what is set aside, and nothing is written for that", () => {
  const file = new SparseFile()
  const { store, disk } = filled(file)
  const { logs } = disk.space
  for (let i = 0; i < 3 * SEGMENT_BLOCKS; i++)
    expect(store.chmod(ROOT_INO, "/old0", 0o600 + (i % 64)) || store.sync()).toBe(0)
  expect(disk.space.logs).toBeGreaterThan(logs + 1)
  expect(zerosWritten(file, () => setAside(disk))).toBe(0)
})

test(
  "what is set aside stays when a large volume gets empty and its file shorter",
  () => {
    const file = new SparseFile()
    const first = filled(file).store
    for (let i = 0; i < 160; i++) expect(put(first, `/new${i}`, 50, PIECE) || first.sync()).toBe(0)
    const size = file.getSize()
    for (let i = 0; i < 160; i++) expect(first.unlink(ROOT_INO, `/new${i}`)).toBe(0)
    expect(first.sync()).toBe(0)
    const { store, disk } = nextTab(file)
    // Until neither the log nor the tree is at the end of the file any more.
    for (let i = 0; i < 3 * SEGMENT_BLOCKS; i++) {
      expect(store.chmod(ROOT_INO, "/old0", 0o600 + (i % 64)) || store.sync()).toBe(0)
      while (disk.step());
    }
    expect(file.getSize()).toBeLessThan((size * 2) / 3)
    expect(zerosWritten(file, () => setAside(disk))).toBeLessThan(SEGMENT)
  },
  HANG_MS,
)

test("the file stays as long as it is when the quota has no room for all that is to be set aside", () => {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, SIZES)
  expect(put(store, "/a", 1, 1) || store.sync()).toBe(0)
  const size = file.getSize()
  file.limit = size + 3 * SEGMENT
  setAside(disk)
  expect(file.getSize()).toBe(size)
})

/** Files of half a MiB that fit after the first ones, with or without room set aside. */
function fitting(file: MemoryFile, hasAside: boolean): number {
  const { store, disk } = mounted(file, SIZES)
  expect(put(store, "/a", 1, 1) || store.sync()).toBe(0)
  if (hasAside) setAside(disk)
  let count = 0
  while ((put(store, `/new${count}`, 50, PIECE) || store.sync()) === 0) count++
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  return count
}

test.each([4, 12, 16])(
  "with a device that has room for %i MiB, less than is set aside, nobody hears of it, and just as much fits",
  (mib) => {
    const [plain, other] = [new SparseFile(), new SparseFile()]
    plain.room = other.room = mib * SEGMENT_BLOCKS
    expect(fitting(other, true)).toBe(fitting(plain, false))
  },
  HANG_MS,
)
test.each([20, 40])(
  "with room for %i MiB programs get what is set aside too, but for what they may have changed and what deletions need",
  (mib) => {
    const [plain, other] = [new SparseFile(), new SparseFile()]
    plain.room = other.room = mib * SEGMENT_BLOCKS
    const kept = Math.ceil((SIZES.pages + 5 * SEGMENT_BLOCKS) / PIECE)
    expect(fitting(other, true)).toBeGreaterThan(fitting(plain, false) - kept)
  },
  HANG_MS,
)
test(
  "programs that save while it is being written get all the room there is",
  () => {
    const [plain, other] = [new SparseFile(), new SparseFile()]
    plain.room = other.room = 12 * SEGMENT_BLOCKS
    const { store, disk } = mounted(other, SIZES)
    expect(put(store, "/a", 1, 1) || store.sync()).toBe(0)
    let count = 0
    for (let errno = 0; errno === 0; count++) {
      for (let i = 0; i < 40 && disk.lacksAside; i++)
        if (disk.needsRoomAside) disk.growForAside()
        else disk.setAside()
      errno = put(store, `/new${count}`, 50, PIECE) || store.sync()
    }
    expect(count - 1).toBe(fitting(plain, false))
  },
  HANG_MS,
)

test.each([20, 40])(
  "when the device gets full after %i steps of that, programs lose no more than was written for it",
  (steps) => {
    const [plain, other] = [new SparseFile(), new SparseFile()]
    plain.room = other.room = 12 * SEGMENT_BLOCKS
    const { store, disk } = mounted(other, SIZES)
    expect(put(store, "/a", 1, 1) || store.sync()).toBe(0)
    const written = zerosWritten(other, () => {
      for (let i = 0; i < steps; i++)
        if (disk.needsRoomAside) disk.growForAside()
        else disk.setAside()
    })
    expect(disk.lacksAside).toBe(true)
    const count = fillUp(store)
    expect(count).toBeGreaterThanOrEqual(fitting(plain, false) - Math.ceil(written / PAGE / PIECE))
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  },
  HANG_MS,
)

/** Blocks that programs hear are free. */
function freeIn(store: SharedStore): number {
  const room: Room = {
    kind: RoomKind.MEMORY,
    blocks: 0,
    free: 0,
    available: 0,
    files: 0,
    freeFiles: 0,
  }
  store.room(0, room)
  return room.free
}
test("a device without room for it does not look full afterwards", () => {
  const file = new SparseFile()
  file.room = 12 * SEGMENT_BLOCKS
  const { store, disk } = mounted(file, SIZES)
  expect(put(store, "/a", 1, 1) || store.sync()).toBe(0)
  const before = freeIn(store)
  setAside(disk)
  expect(put(store, "/a", 2, 1) || store.sync()).toBe(0)
  expect(freeIn(store)).toBeGreaterThan(before - SEGMENT_BLOCKS)
})

test.each([12, 20, 40])(
  "with a quota of %i MiB, nobody hears of it, and just as much fits",
  (mib) => {
    const [plain, other] = [new MemoryFile(), new MemoryFile()]
    plain.limit = other.limit = mib * SEGMENT
    expect(fitting(other, true)).toBe(fitting(plain, false))
  },
  HANG_MS,
)
