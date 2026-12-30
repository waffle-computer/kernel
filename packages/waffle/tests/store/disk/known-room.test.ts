import type { Programs } from "../programs.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { PAGE, PAGE_WORDS } from "../../../kernel/tables/store.ts"
import { tellHidden } from "../../../store/disk/disk-hold.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { afterPowerCut, type Day, liveDay, synced } from "../disk-day.ts"
import { put as putNow, valueOf } from "../one-value.ts"
import {
  afterCut,
  deleteOld,
  fillOld,
  fillUp,
  filled,
  nextTab,
  oldIn,
  pagesOf,
  PIECE,
  put,
  setAside,
  SparseFile,
  without,
} from "../full-device.ts"
import type { Mounted } from "../mounted.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

/** Which blocks have a place on a device that is full: a tab may count only what the file proves, or what it wrote itself. */

const HANG_MS = 60_000
const MINUTE_MS = 60_000

/** So many commits that a tree is written after the last file, and the next mount has all blocks from its map. */
function writeTree({ store, disk }: Mounted, path: string): void {
  for (let i = 0; i < 4.5 * SEGMENT_BLOCKS; i++) {
    expect(store.chmod(path, 0o600 + (i % 64)) || store.sync()).toBe(0)
    while (disk.step());
  }
  expect(disk.checkpoints).toBeGreaterThan(0)
}
function deletesOld(file: SparseFile, { store, disk }: Mounted): void {
  deleteOld(store, 8)
  expect(store.sync()).toBe(0)
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  expect(oldIn(afterCut(file))).toEqual(without(8))
}

test.each([0, 16])(
  "files can be deleted on a full device after the volume was opened again, with %i MiB more in files",
  (mib) => {
    const file = new SparseFile()
    const first = filled(file)
    for (let i = 0; i < mib; i++)
      expect(put(first.store, `/more${i}`, 40, 2 * PIECE) || first.store.sync()).toBe(0)
    writeTree(first, "/old9")
    setAside(first.disk)
    const next = nextTab(file)
    file.room = 0
    fillUp(next.store)
    deletesOld(file, next)
  },
  HANG_MS,
)

test(
  "what the next tab deletes on a full device makes room for just as much",
  () => {
    const file = new SparseFile()
    filled(file)
    file.room = 0
    const { store } = nextTab(file)
    store.unlink(`/new${fillUp(store)}`)
    deleteOld(store, 16)
    expect(store.sync()).toBe(0)
    for (let i = 0; i < 14; i++) expect(put(store, `/next${i}`, 60, PIECE) || store.sync()).toBe(0)
    for (let i = 0; i < 14; i++) expect(pagesOf(afterCut(file), `/next${i}`, 60)).toBe(PIECE)
  },
  HANG_MS,
)

test(
  "what the log has gone over is set aside anew, and the next tab finds all of it",
  () => {
    const file = new SparseFile()
    const first = filled(file)
    writeTree(first, "/old9")
    setAside(first.disk)
    const { store, disk } = nextTab(file)
    expect(put(store, "/a", 1, 1) || store.sync()).toBe(0)
    expect(disk.lacksAside).toBe(false)
  },
  HANG_MS,
)

test.each([0, 1, 3])(
  "a tab that ends before all is set aside leaves that to the next one, which has saved %i times more since",
  (more) => {
    const file = new SparseFile()
    const first = nextTab(file).store
    expect(put(first, "/a", 1, 1) || first.sync()).toBe(0)
    const next = nextTab(file)
    fillOld(next)
    setAside(next.disk)
    expect(next.disk.lacksAside).toBe(false)
    expect(file.wronglyWritten(next.disk)).toBe(0)
    for (let i = 0; i < more; i++)
      expect(put(next.store, "/a", 2 + i, 1) || next.store.sync()).toBe(0)
    file.room = 0
    deletesOld(file, next)
  },
  HANG_MS,
)

/** Something other than a save finds out that the device is full. */
const FINDERS: Record<string, (next: Mounted) => void> = {
  "the next tree": ({ store, disk }) => {
    expect(store.chmod("/old9", 0o600) || store.sync()).toBe(0)
    disk.checkpointAt = 1
    for (let i = 0; i < 50 && disk.step(); i++);
    disk.checkpointAt = 4 * SEGMENT
  },
  "changes that are written before their save": ({ store, disk }) => {
    expect(store.chmod("/old9", 0o600) || store.sync()).toBe(0)
    for (let i = 0; i < 100 && !disk.space.isDeviceFull; i++) {
      expect(put(store, "/large", 9, 3 * PIECE)).toBe(0)
      disk.putDown()
    }
  },
}
test.each(Object.keys(FINDERS))(
  "what an earlier tab has set aside is there when %s finds the device full",
  (finder) => {
    const file = new SparseFile()
    filled(file)
    file.room = 0
    const next = nextTab(file)
    FINDERS[finder]!(next)
    expect(next.disk.space.isDeviceFull).toBe(true)
    deletesOld(file, next)
  },
  HANG_MS,
)

test(
  "the next tab gives nothing back of what it finds, although programs have used some of it",
  () => {
    const file = new SparseFile()
    const { store } = filled(file)
    for (let i = 0; i < 28; i++) expect(put(store, `/more${i}`, 40, PIECE) || store.sync()).toBe(0)
    // These went to the end of the file.
    for (let i = 18; i < 22; i++) expect(store.unlink(`/more${i}`)).toBe(0)
    for (let i = 0; i < 5; i++) expect(store.chmod("/old9", 0o600 + i) || store.sync()).toBe(0)
    file.room = 0
    const next = nextTab(file)
    expect(next.store.chmod("/old9", 0o600) || next.store.sync()).toBe(0)
    expect(next.disk.lacksAside).toBe(true)
    const { placed } = file
    setAside(next.disk)
    expect(file.placed).toBe(placed)
    deletesOld(file, next)
  },
  HANG_MS,
)

test(
  "marks that are wrong keep no file from being deleted, and count no more once the device has refused a write there",
  () => {
    const file = new SparseFile()
    const first = filled(file)
    const { segments } = first.disk.space
    // More than what programs could still write and the log, or contents would never get there.
    const wrong = 10
    const mark = markIn(file)
    file.truncate((segments + wrong) * SEGMENT)
    for (let segment = segments; segment < segments + wrong; segment++) {
      mark[2] = segment
      file.write(new Uint8Array(mark.buffer), { at: (segment + 1) * SEGMENT - PAGE })
    }
    file.flush()
    file.room = 0
    const next = nextTab(file)
    const last = fillUp(next.store)
    // One refused write is enough for each of them.
    const tried = file.refused.filter((block) => block >= segments * SEGMENT_BLOCKS)
    expect(tried.length).toBeGreaterThan(0)
    expect(file.wronglyWritten(next.disk)).toBe((wrong - tried.length) * (SEGMENT_BLOCKS - 1))
    next.store.unlink(`/new${last}`)
    deletesOld(file, next)
  },
  HANG_MS,
)
/** Flushes until what was deleted is free. */
const FREEING: Record<string, (tab: Mounted) => void> = {
  "some commits": ({ store }) => {
    for (let i = 0; i < 8; i++) expect(store.chmod("/old9", 0o600 + i) || store.sync()).toBe(0)
  },
  // The next mount sees only one commit after the map, and takes what that gave up for still in use.
  "only what is set aside": ({ disk }) => setAside(disk),
}
test.each(Object.keys(FREEING))(
  "a file that was shorter for a while has no place for what was there before: after %s",
  (freeing) => {
    const file = new SparseFile()
    const first = nextTab(file)
    fillOld(first)
    for (let i = 0; i < 160; i++)
      expect(put(first.store, `/big${i}`, 40, PIECE) || first.store.sync()).toBe(0)
    expect(first.store.unlink("/old3")).toBe(0)
    FREEING["some commits"]!(first)
    // A new tab looks for room from the start of the file, so its tree goes where that one was, and nothing else is at the end.
    const tab = nextTab(file)
    const { store, disk } = tab
    disk.checkpointAt = 1
    for (let i = 0; i < 20; i++) {
      expect(store.chmod("/old9", 0o600 + i) || store.sync()).toBe(0)
      while (disk.step());
    }
    expect(disk.checkpoints).toBeGreaterThan(0)
    disk.checkpointAt = 4 * SEGMENT
    const size = file.getSize()
    for (let i = 0; i < 160; i++) expect(store.unlink(`/big${i}`)).toBe(0)
    expect(store.sync()).toBe(0)
    FREEING[freeing]!(tab)
    expect(file.getSize()).toBeLessThan(size - 40 * SEGMENT)
    file.truncate(size)
    file.flush()
    const next = nextTab(file)
    expect(file.wronglyWritten(next.disk)).toBe(0)
    expect(put(next.store, "/a", 1, 1) || next.store.sync()).toBe(0)
    expect(file.wronglyWritten(next.disk)).toBe(0)
  },
  HANG_MS,
)
/** The last block of a segment that was set aside. */
function markIn(file: SparseFile): Int32Array {
  const words = new Int32Array(PAGE_WORDS)
  for (let segment = file.getSize() / SEGMENT - 1; segment > 0; segment--) {
    file.read(new Uint8Array(words.buffer), { at: (segment + 1) * SEGMENT - PAGE })
    if (words[2] === segment) return words
  }
  throw new Error("nothing is set aside")
}

// ---- With the disk Worker's own loop ----

function* saved(day: Day, path: string, value: number, pages = 1): Generator<number, void> {
  expect(putNow(day.store, path, value, pages)).toBe(pages * PAGE)
  expect(yield* synced(day)).toBe(0)
}
const deleted = (store: Programs): number => valueOf(store, "/f0")

test(
  "a visit of 0.2 seconds, then a long one, then a device that is full: a deletion is saved",
  async () => {
    const file = new SparseFile()
    await liveDay(file, function* (day) {
      yield* saved(day, "/first", 1)
      yield 200
    })
    await liveDay(file, function* (day) {
      for (let i = 0; i < 16; i++) yield* saved(day, `/f${i}`, 2, 64)
      yield MINUTE_MS
      file.room = 0
      for (let i = 0; i < 16; i++) expect(day.store.unlink(`/f${i}`)).toBe(0)
      expect(yield* synced(day)).toBe(0)
    })
    expect(deleted(afterPowerCut(file))).toBeLessThan(0)
  },
  HANG_MS,
)

test("nothing is set aside in a volume that nobody writes to", async () => {
  const file = new SparseFile()
  await liveDay(file, function* () {
    yield MINUTE_MS
  })
  expect(file.placed).toBeLessThan(SEGMENT_BLOCKS)
})

test("nothing is set aside while the page is hidden, and all of it once somebody looks", async () => {
  const file = new SparseFile()
  await liveDay(file, function* (day) {
    tellHidden(day.w, true)
    yield* saved(day, "/a", 1)
    yield MINUTE_MS
    expect(file.placed).toBeLessThan(SEGMENT_BLOCKS)
    tellHidden(day.w, false)
    yield 10
    tellHidden(day.w, true)
    const { placed } = file
    yield MINUTE_MS
    expect(file.placed).toBe(placed)
    tellHidden(day.w, false)
    yield MINUTE_MS
    expect(file.placed).toBeGreaterThan(16 * SEGMENT_BLOCKS)
  })
})
test("a page that ends while it is hidden leaves nothing of that to the next one", async () => {
  const file = new SparseFile()
  await liveDay(file, function* (day) {
    tellHidden(day.w, true)
    yield* saved(day, "/a", 1)
  })
  await liveDay(file, function* (day) {
    yield* saved(day, "/a", 2)
    yield MINUTE_MS
  })
  expect(file.placed).toBeGreaterThan(16 * SEGMENT_BLOCKS)
})

test("a device that refuses the zeros, and then a shorter file, does not end the disk Worker", async () => {
  const file = new SparseFile()
  const shorter = spyOn(file, "truncate")
  await liveDay(file, function* (day) {
    yield* saved(day, "/a", 1)
    file.room = 1000
    file.staysLong = true
    shorter.mockClear()
    yield MINUTE_MS
    expect(shorter.mock.results.some(({ type }) => type === "throw")).toBe(true)
    yield* saved(day, "/a", 2)
  })
  expect(valueOf(afterPowerCut(file), "/a")).toBe(2)
})
