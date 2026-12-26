import { expect, spyOn, test } from "bun:test"
import {
  check,
  checkDisk,
  PAGE,
  ROOT_INO,
  type Room,
  RoomKind,
  type SharedStore,
} from "../../kernel/core.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { ASIDE, RESERVE, SEGMENT, SEGMENT_BLOCKS, SegmentUse } from "../../../store/disk/space.ts"
import {
  afterCut,
  deleteOld,
  filled,
  fillOld,
  fillUp,
  nextTab,
  oldIn,
  pagesOf,
  PIECE,
  put,
  setAside,
  setSomeAside,
  SIZES,
  SparseFile,
  without,
} from "../full-device.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"

const HANG_MS = 60_000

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
    // Each tab counts only what it knows to be written, so there are fewer of them than the device has room for.
    expect(checked).toBeGreaterThan(2)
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

test("the last save asks too whether the device has room again", () => {
  const file = new SparseFile()
  const { store, disk } = nextTab(file)
  expect(put(store, "/a", 1, 1) || store.sync()).toBe(0)
  file.room = 0
  expect(put(store, "/last", 2, PIECE)).toBe(0)
  for (let i = 0; i < 2; i++) {
    disk.save(true, true)
    expect(disk.isRefused).toBe(true)
  }
  file.room = Infinity
  disk.save(true, true)
  expect(disk.isRefused).toBe(false)
  expect(pagesOf(afterCut(file), "/last", 2)).toBe(PIECE)
})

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
    expect(disk.lacksAside).toBe(false)
  },
  HANG_MS,
)

test(
  "nor by a tab whose first sync has nothing to save",
  () => {
    const file = new SparseFile()
    const first = mounted(file, SIZES)
    expect(put(first.store, "/a", 1, 1) || first.store.sync()).toBe(0)
    setAside(first.disk)
    const { store, disk } = mounted(file, SIZES)
    expect(store.sync()).toBe(0)
    expect(put(store, "/a", 2, 1) || store.sync()).toBe(0)
    expect(disk.lacksAside).toBe(false)
  },
  HANG_MS,
)

/** The browser ends the handle once, at one of its reads. */
class EndingFile extends MemoryFile {
  /** So many reads until then. */
  left = Infinity
  override read(into: Uint8Array, options: { at: number }): number {
    if (--this.left === 0) throw new HandleLost("ended")
    return super.read(into, options)
  }
}
/** The segments that the next tab takes for written after its first save, when its handle ends at that read. */
function foundIn(volume: MemoryFile, read: number): { marked: number[]; hasEnded: boolean } {
  const file = new EndingFile(volume)
  const { store, disk } = nextTab(file)
  file.left = read
  put(store, "/a", 2, 1)
  store.sync()
  const hasEnded = file.left <= 0
  if (hasEnded) expect(disk.isStillMine()).toBe(true)
  expect(store.sync()).toBe(0)
  return { marked: Array.from(disk.space.marked).toSorted((a, b) => a - b), hasEnded }
}
test(
  "the next tab finds all of it, also when its file ends while it looks",
  () => {
    const volume = new MemoryFile()
    filled(volume)
    const { marked } = foundIn(volume, Infinity)
    expect(marked.length).toBeGreaterThanOrEqual(ASIDE)
    let read = 1
    for (let next = foundIn(volume, read); next.hasEnded; next = foundIn(volume, ++read))
      expect([read, next.marked]).toEqual([read, marked])
    expect(read).toBeGreaterThan(marked.length)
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

/** The next tab doesn't know what was written in the room that others have given up. */
test.each([
  ["the same tab", 1],
  ["the next tab", ASIDE + RESERVE],
] as const)(
  "what is set aside is there again when a large volume gets empty and its file shorter, in %s",
  (tab, most) => {
    const file = new SparseFile()
    const first = filled(file)
    for (let i = 0; i < 160; i++)
      expect(put(first.store, `/new${i}`, 50, PIECE) || first.store.sync()).toBe(0)
    const size = file.getSize()
    for (let i = 0; i < 160; i++) expect(first.store.unlink(ROOT_INO, `/new${i}`)).toBe(0)
    expect(first.store.sync()).toBe(0)
    const { store, disk } = TABS[tab]!(first, file)
    // Until neither the log nor the tree is at the end of the file any more.
    for (let i = 0; i < 3 * SEGMENT_BLOCKS; i++) {
      expect(store.chmod(ROOT_INO, "/old0", 0o600 + (i % 64)) || store.sync()).toBe(0)
      while (disk.step());
    }
    expect(file.getSize()).toBeLessThan((size * 2) / 3)
    expect(zerosWritten(file, () => setAside(disk))).toBeLessThan(most * SEGMENT)
    expect(zerosWritten(file, () => setAside(disk))).toBe(0)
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

/** Files of half a MiB that fit after the first one, and after something else. */
function fitting(file: MemoryFile, meanwhile: (mount: Mounted) => void = () => {}): number {
  const { store, disk } = mounted(file, SIZES)
  expect(put(store, "/a", 1, 1) || store.sync()).toBe(0)
  meanwhile({ store, disk })
  let count = 0
  while ((put(store, `/new${count}`, 50, PIECE) || store.sync()) === 0) count++
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  return count
}

const allAside = ({ disk }: Mounted): void => setAside(disk)
/** The browser ends the file when some of it is written, so the volume looks at its own marks before its next save. */
function endedMeanwhile({ store, disk }: Mounted): void {
  while (disk.space.marked.size <= RESERVE) setSomeAside(disk)
  expect(disk.isStillMine()).toBe(true)
  expect(put(store, "/a", 2, 1) || store.sync()).toBe(0)
  setAside(disk)
}

/** So many files fit into the two segments of the log. With little room those are written, and nothing else. */
const LOG_PIECES = (2 * SEGMENT_BLOCKS) / PIECE
test.each([4, 12, 16])(
  "with a device that has room for %i MiB, less than is set aside, nobody hears of it, and programs lose only the log's own room",
  (mib) => {
    const [plain, other] = [new SparseFile(), new SparseFile()]
    plain.room = other.room = mib * SEGMENT_BLOCKS
    const lost = fitting(plain) - fitting(other, allAside)
    expect([lost >= 0, lost <= LOG_PIECES]).toEqual([true, true])
  },
  HANG_MS,
)
test(
  "that is so too when the file has ended meanwhile",
  () => {
    const [plain, other] = [new SparseFile(), new SparseFile()]
    plain.room = other.room = 12 * SEGMENT_BLOCKS
    expect(fitting(plain) - fitting(other, endedMeanwhile)).toBeLessThanOrEqual(LOG_PIECES)
  },
  HANG_MS,
)
test.each([3, 8, 14])(
  "files can be deleted, and the one that did not fit, when the device had room for %i MiB of what is set aside",
  (mib) => {
    const file = new SparseFile()
    const { store, disk } = nextTab(file)
    fillOld({ store, disk })
    file.room = mib * SEGMENT_BLOCKS
    setAside(disk)
    expect(store.unlink(ROOT_INO, `/new${fillUp(store)}`)).toBe(0)
    deleteOld(store, 8)
    expect(store.sync()).toBe(0)
    expect(oldIn(afterCut(file))).toEqual(without(8))
  },
  HANG_MS,
)
test(
  "the first MiB that are set aside are enough to delete files when others fill the device after that",
  () => {
    const file = new SparseFile()
    const { store, disk } = nextTab(file)
    fillOld({ store, disk })
    // The log's own room, and a bit more.
    for (let size = 0; size < (RESERVE + 1) * SEGMENT;)
      size += zerosWritten(file, () => setSomeAside(disk))
    expect(disk.lacksAside).toBe(true)
    file.room = 0
    deleteOld(store, 8)
    expect(store.sync()).toBe(0)
    expect(oldIn(afterCut(file))).toEqual(without(8))
  },
  HANG_MS,
)
test.each([20, 40])(
  "with room for %i MiB programs get what is set aside too, but for what they may have changed and what deletions need",
  (mib) => {
    const [plain, other] = [new SparseFile(), new SparseFile()]
    plain.room = other.room = mib * SEGMENT_BLOCKS
    const kept = Math.ceil((SIZES.pages + 5 * SEGMENT_BLOCKS) / PIECE)
    expect(fitting(other, allAside)).toBeGreaterThan(fitting(plain) - kept)
  },
  HANG_MS,
)
test(
  "programs that save while it is being written lose only the log's own room",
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
    expect(count - 1).toBeGreaterThanOrEqual(fitting(plain) - LOG_PIECES)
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
    expect(count).toBeGreaterThanOrEqual(fitting(plain) - Math.ceil(written / PAGE / PIECE))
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
    expect(fitting(other, allAside)).toBe(fitting(plain))
  },
  HANG_MS,
)
