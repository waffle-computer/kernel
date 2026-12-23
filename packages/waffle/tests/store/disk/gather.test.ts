import { expect, test } from "bun:test"
import { check, checkDisk } from "../check.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import {
  Head,
  layoutOf,
  PAGE,
  type StoreSizes as Sizes,
  SharedStore,
  StoreErrno as Errno,
  OpenFlag,
  ROOT_INO,
} from "../../kernel/core.ts"
import { readRoot } from "../../../store/disk/root.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../memory-file.ts"

/** Room in memory comes from writing, without a flush. Such a flush would stop everybody who needs the disk, and nobody has asked to be safe. */
const SMALL: Sizes = { inodes: 48, dentries: 96, handles: 16, pages: 64 }
/** So much hangs on one commit at most, and a step more. */
const GATHERED_MOST = (16 << 20) + (1 << 20)
interface Volume {
  store: SharedStore
  disk: SharedDisk
  file: MemoryFile
}
function volume(file: MemoryFile, sizes = SMALL): Volume {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, 9, file)
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk, file }
}
function put(store: SharedStore, path: string, value: number, pages = 1): void {
  const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.TRUNC, 0o644)
  expect(h).toBeGreaterThan(0)
  for (let page = 0; page < pages; page++)
    expect(store.write(h, new Uint8Array(PAGE).fill(value + page), page * PAGE)).toBe(PAGE)
  expect(store.close(h)).toBe(0)
}
/** The first byte of each page, or the errno. */
function values(store: SharedStore, path: string): number[] {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return [h]
  const found: number[] = []
  const into = new Uint8Array(PAGE)
  for (let page = 0; store.read(h, into, page * PAGE) > 0; page++)
    found.push(into.every((byte) => byte === into[0]) ? into[0]! : NaN)
  store.close(h)
  return found
}
/** What the next page would find if the power went now, with nothing or with all of what no flush has covered. */
function crashes({ file }: Volume): Volume[] {
  return [() => false, () => true, (sector: number) => sector % 3 === 0].map((keep) =>
    volume(file.crashed(keep), { ...SMALL, inodes: 512, dentries: 1024 }),
  )
}
function isWhole({ store, disk }: Volume): void {
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
}

test("a program that makes and deletes many files, and writes more than fits, waits for no flush. A crash shows the last commit, and a sync saves all", () => {
  const it = volume(new MemoryFile())
  const { store, disk, file } = it
  put(store, "/saved", 1, 3)
  expect(store.sync()).toBe(0)
  const { flushes } = file
  // Twenty times the rows, and forty times the pages, but less than may hang on one commit.
  for (let i = 0; i < 1000; i++) {
    put(store, "/new", i & 0x7f)
    expect(store.rename(ROOT_INO, "/new", ROOT_INO, `/kept-${i % 5}`)).toBe(0)
    if (i % 25 === 0) put(store, "/saved", 100, 60)
  }
  put(store, "/saved", 100, 50)
  expect(file.flushes).toBe(flushes)
  isWhole(it)
  for (const after of crashes(it)) {
    expect([values(after.store, "/saved"), values(after.store, "/kept-1")]).toEqual([
      [1, 2, 3],
      [-Errno.NOENT],
    ])
    isWhole(after)
  }
  expect(disk.isGathering).toBe(true)
  expect(store.sync()).toBe(0)
  expect(file.flushes).toBe(flushes + 1)
  expect(disk.isGathering).toBe(false)
  for (const after of crashes(it)) {
    expect(values(after.store, "/saved")).toEqual(Array.from({ length: 50 }, (_, i) => 100 + i))
    expect(values(after.store, "/kept-1")).toEqual([996 & 0x7f])
    isWhole(after)
  }
})

test("a sync saves what was only written, also when nothing has changed since", () => {
  const it = volume(new MemoryFile())
  expect(it.store.sync()).toBe(0)
  const { flushes } = it.file
  put(it.store, "/a", 7)
  it.disk.putDown()
  expect(it.file.flushes).toBe(flushes)
  for (const after of crashes(it)) expect(values(after.store, "/a")).toEqual([-Errno.NOENT])
  expect(it.store.sync()).toBe(0)
  for (const after of crashes(it)) expect(values(after.store, "/a")).toEqual([7])
})

test("not more than 16 MiB hang on one commit", () => {
  const { store, file } = volume(new MemoryFile(), { ...SMALL, pages: 1024 })
  let most = 0
  let since = 0
  const { flush, write } = MemoryFile.prototype
  file.flush = () => {
    since = 0
    flush.call(file)
  }
  file.write = (from, options) => {
    since += from.length
    most = Math.max(most, since)
    return write.call(file, from, options)
  }
  put(store, "/first", 1)
  expect(store.sync()).toBe(0)
  for (let round = 0; round < 48; round++) put(store, `/large-${round % 3}`, round, 384)
  expect(most).toBeGreaterThan(GATHERED_MOST / 2)
  expect(most).toBeLessThan(GATHERED_MOST + 4 * 1024 * PAGE)
})

test("what was written through an open file that ended is written again, also when memory does not have it any more", () => {
  const it = volume(new MemoryFile())
  const { store, disk, file } = it
  // The first flush through a file is never left out, because nobody knows what happened to it before.
  expect(store.sync()).toBe(0)
  put(store, "/a", 1, 50)
  // This pushes the first ones out of memory.
  put(store, "/b", 60, 55)
  expect(disk.isGathering).toBe(true)
  file.forget()
  expect(disk.isStillMine(readRoot(file))).toBe(true)
  expect(store.sync()).toBe(0)
  for (const after of crashes(it)) {
    expect(values(after.store, "/a")).toEqual(Array.from({ length: 50 }, (_, i) => 1 + i))
    expect(values(after.store, "/b")).toEqual(Array.from({ length: 55 }, (_, i) => 60 + i))
    isWhole(after)
  }
})

test("a file that cannot grow takes what it can, says that it is full, and goes on when there is room", () => {
  const it = volume(new MemoryFile())
  const { store, file } = it
  put(store, "/saved", 1)
  expect(store.sync()).toBe(0)
  file.limit = file.data.length
  const h = store.open(ROOT_INO, "/large", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  let pages = 0
  let errno = 0
  for (; errno >= 0 && pages < 4096; pages++)
    errno = store.write(h, new Uint8Array(PAGE).fill(pages), pages * PAGE)
  expect(errno).toBe(-Errno.NOSPC)
  store.close(h)
  expect(store.unlink(ROOT_INO, "/large")).toBe(0)
  put(store, "/small", 9)
  expect(store.sync()).toBe(0)
  for (const after of crashes(it)) {
    expect([
      values(after.store, "/saved"),
      values(after.store, "/small"),
      values(after.store, "/large"),
    ]).toEqual([[1], [9], [-Errno.NOENT]])
    isWhole(after)
  }
})

test("a directory gets its place in memory although another program takes everything that comes free, a few times in a row", () => {
  const it = volume(new MemoryFile())
  const { store, file } = it
  expect(store.mkdir(ROOT_INO, "/far", 0o755)).toBe(0)
  for (let i = 0; i < 8; i++) put(store, `/far/${i}`, i)
  expect(store.sync()).toBe(0)
  // The next page has only the names of `/` in memory.
  const next = volume(file.crashed(() => false))
  const busy = new SharedStore(next.store.w.buffer as SharedArrayBuffer, next.store.at, 2)
  let takes = 0
  const takeAll = (): void => {
    if (takes === 0) return
    takes--
    // So that the disk has something to write next time.
    put(busy, "/page", takes)
    for (let i = 0; ; i++) {
      const h = busy.open(ROOT_INO, `/busy-${takes}-${i}`, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
      if (h < 0) return
      busy.close(h)
      busy.unlink(ROOT_INO, `/busy-${takes}-${i}`)
    }
  }
  put(next.store, "/mine", 1)
  expect(next.store.sync()).toBe(0)
  // One page is written each time, after what has changed was taken note of and before anybody looks for room again.
  const { write } = MemoryFile.prototype
  next.file.write = (from, options) => {
    takeAll()
    return write.call(next.file, from, options)
  }
  takes = 1
  takeAll()
  takes = 5
  expect(values(next.store, "/far/3")).toEqual([3])
  expect(takes).toBe(0)
  // The same for whoever makes a file, also when no directory can leave.
  const held = next.store.open(ROOT_INO, "/far/3", OpenFlag.READ, 0)
  takes = 1
  takeAll()
  takes = 12
  put(next.store, "/new", 4)
  expect(takes).toBe(0)
  expect(values(next.store, "/new")).toEqual([4])
  next.store.close(held)
  isWhole(next)
})

test("whoever needs more pages than a quarter gets them, when enough can leave", () => {
  const { store, disk } = volume(new MemoryFile())
  const quarter = SMALL.pages >> 2
  const h = store.open(ROOT_INO, "/a", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  for (let page = 0; store.w[Head.PAGES_LEFT]! > quarter + 1; page++)
    expect(store.write(h, new Uint8Array(PAGE).fill(1), page * PAGE)).toBe(PAGE)
  store.close(h)
  expect(store.sync()).toBe(0)
  expect(store.w[Head.PAGES_LEFT]).toBe(quarter + 1)
  expect(disk.loader.room!(quarter + 6)).toBe(0)
  expect(store.w[Head.PAGES_LEFT]).toBeGreaterThanOrEqual(quarter + 6)
})
