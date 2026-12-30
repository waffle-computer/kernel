import { afterAll, expect, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { loseDisk } from "../../kernel/core.ts"
import { Head, LoadField, LoadState, PAGE } from "../../../kernel/tables/store.ts"
import { Errno, newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { ROOT_BLOCKS, SEGMENT } from "../../../store/disk/space.ts"
import { MemoryFile, SECTOR } from "../memory-file.ts"
import { type Mounted, mounted, type Sizes } from "../mounted.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

const SIZES: Sizes = { inodes: 256, pages: 256 }
interface Volume extends Mounted {
  readonly file: MemoryFile
}
const volume = (file = new MemoryFile(), sizes = SIZES): Volume => ({
  file,
  ...mounted(file, sizes),
})
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
function put(store: Programs, path: string, pages: number, value: number): number {
  const h = store.open(path, NEW, 0o644)
  if (h < 0) return h
  const n = store.write(h, new Uint8Array(pages * PAGE).fill(value), 0)
  store.close(h)
  return n
}
function holds(store: Programs, path: string, pages: number, value: number): boolean {
  const h = store.open(path, OpenFlag.READ, 0)
  const into = new Uint8Array(pages * PAGE + 1)
  const n = store.read(h, into, 0)
  store.close(h)
  return n === pages * PAGE && into.subarray(0, n).every((b) => b === value)
}

/** Blocks in use for contents of files. */
const contents = (disk: SharedDisk): number =>
  disk.space.contents - ROOT_BLOCKS - disk.ownBlocks().length

/** Files of 16 pages until one is refused. How many there are. */
function fill(store: Programs): number {
  let made = 0
  while (made < 500 && put(store, `/new-${made}`, 16, 2) === 16 * PAGE) made++
  expect(made).toBeGreaterThan(0)
  expect(made).toBeLessThan(500)
  return made
}

test("the disk cannot take a request again while the loader is answering it", () => {
  const first = volume()
  expect(put(first.store, "/saved", 1, 7)).toBe(PAGE)
  expect(first.store.sync()).toBe(0)
  const { store, disk } = volume(first.file)
  let loads = 0
  store.loader = {
    ...disk.loader,
    load: (row, start, count) => {
      loads++
      expect(disk.serveLoads(false)).toBe(false)
      return disk.loader.load(row, start, count)
    },
  }
  expect(holds(store, "/saved", 1, 7)).toBe(true)
  expect(loads).toBe(1)
})

test("a volume that may not grow refuses what it cannot save, saves all it accepted, and goes on when there is room", () => {
  const { store, disk, file } = volume()
  for (let i = 0; i < 60; i++) expect(put(store, `/old-${i}`, 32, 1)).toBe(32 * PAGE)
  expect(store.sync()).toBe(0)
  file.limit = file.getSize()
  const made = fill(store)
  // Nothing can be added, and names can still change.
  expect(store.mkdir("/more", 0o755)).toBe(-Errno.NOSPC)
  expect(store.rename("/old-7", "/seven")).toBe(0)
  for (let i = 0; i < 3; i++) expect(store.sync()).toBe(0)
  const crashed = volume(file.crashed(() => false))
  for (const { store: found } of [{ store }, crashed]) {
    for (let i = 0; i < made; i++) expect(holds(found, `/new-${i}`, 16, 2)).toBe(true)
    expect(holds(found, "/seven", 32, 1)).toBe(true)
  }
  // Deleting makes room, in the same file, and the next call that adds something finds it.
  for (let i = 10; i < 60; i++) expect(store.unlink(`/old-${i}`)).toBe(0)
  expect(put(store, "/after", 8, 3)).toBe(8 * PAGE)
  expect(store.sync()).toBe(0)
  expect(file.getSize()).toBeLessThanOrEqual(file.limit)
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
  expect(holds(volume(file.crashed(() => false)).store, "/after", 8, 3)).toBe(true)
})

test("a machine without disk space keeps what it could not save, says so at every sync, and saves it later", () => {
  const { store, disk, file } = volume()
  expect(put(store, "/old", 32, 1)).toBe(32 * PAGE)
  expect(store.sync()).toBe(0)
  file.isDiskFull = true
  const made = fill(store)
  for (let i = 0; i < 3; i++) expect(store.sync()).toBe(-Errno.NOSPC)
  for (let i = 0; i < made; i++) expect(holds(store, `/new-${i}`, 16, 2)).toBe(true)
  expect(store.mkdir("/more", 0o755)).toBe(-Errno.NOSPC)
  expect(store.rename("/old", "/renamed")).toBe(0)
  expect(checkDisk(store, disk)).toEqual([])
  // A crash now shows the last state that was saved.
  const crashed = volume(file.crashed(() => true))
  expect(holds(crashed.store, "/old", 32, 1)).toBe(true)
  expect(crashed.store.stat("/new-0", true, newStat())).toBe(-Errno.NOENT)
  file.isDiskFull = false
  expect(put(store, "/after", 8, 3)).toBe(8 * PAGE)
  expect(store.sync()).toBe(0)
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
  const again = volume(file.crashed(() => false))
  for (let i = 0; i < made; i++) expect(holds(again.store, `/new-${i}`, 16, 2)).toBe(true)
  expect(holds(again.store, "/after", 8, 3)).toBe(true)
  expect(holds(again.store, "/renamed", 32, 1)).toBe(true)
})

test("names can be saved and files deleted on a disk that is full to the last byte", () => {
  const { store, disk, file } = volume(new MemoryFile(), { inodes: 2048, pages: 256 })
  disk.checkpointAt = 1 << 16
  let made = 0
  for (; made < 40; made++) expect(put(store, `/f${made}`, 32, 1)).toBe(32 * PAGE)
  expect(store.sync()).toBe(0)
  file.limit = file.getSize()
  // Many small commits without contents: the log grows, moves to new segments and starts again, all inside the file.
  for (let round = 0; round < 3000; round++) {
    expect(store.chmod(`/f${round % made}`, 0o600 + (round % 8))).toBe(0)
    expect(store.sync()).toBe(0)
    disk.step()
  }
  expect(disk.checkpoints).toBeGreaterThan(3)
  for (let i = 0; i < made; i++) {
    expect(store.unlink(`/f${i}`)).toBe(0)
    expect(store.sync()).toBe(0)
  }
  expect(checkDisk(store, disk)).toEqual([])
  expect(contents(disk)).toBe(0)
  expect(put(store, "/again", 32, 5)).toBe(32 * PAGE)
  expect(store.sync()).toBe(0)
})

/** Take every free block of a volume that may not grow, except as many as stay in `left`. */
function takeAll({ space }: SharedDisk): number[] {
  const taken: number[] = []
  try {
    for (;;) {
      const run = space.take(256)
      for (let i = 0; i < run.count; i++) taken.push(run.block + i)
    }
  } catch {
    return taken
  }
}

test("a commit that reached the log only at the second try stays when the next one is cut short", () => {
  const { store, disk, file } = volume()
  put(store, "/a", 3, 1)
  expect(store.sync()).toBe(0)
  const log = disk.log.place.segment * SEGMENT
  file.write = (from, options) => {
    if (options.at >= log && options.at < log + SEGMENT)
      throw new DOMException("no more room", "QuotaExceededError")
    return MemoryFile.prototype.write.call(file, from, options)
  }
  expect(put(store, "/a", 3, 2)).toBe(3 * PAGE)
  expect(store.sync()).toBe(-Errno.NOSPC)
  // The contents did reach the disk. The records of that go into the next group, together with the end of the file.
  const stat = newStat()
  expect(store.stat("/a", true, stat)).toBe(0)
  const first = [0, 1, 2].map((page) => disk.index.blockOf(stat.ino, page))
  expect(store.unlink("/a")).toBe(0)
  file.write = MemoryFile.prototype.write
  expect(store.sync()).toBe(0)
  // Leave the next commit only the blocks of the file that is gone, if they are free.
  file.limit = file.getSize()
  const taken = takeAll(disk)
  const free = first.filter((block) => taken.includes(block))
  for (const block of free.length > 0 ? free : taken.slice(-3)) disk.space.release(block)
  const chunk = (disk.log.place.segment * SEGMENT + disk.log.place.at) / SECTOR
  let cut: MemoryFile | undefined
  file.flush = () => {
    cut ??= file.crashed((sector) => sector < chunk || sector >= chunk + PAGE / SECTOR)
    MemoryFile.prototype.flush.call(file)
  }
  expect(put(store, "/b", 3, 3)).toBe(3 * PAGE)
  expect(store.sync()).toBe(0)
  const { store: found } = volume(cut)
  expect(found.stat("/a", true, newStat())).toBe(-Errno.NOENT)
  expect(found.stat("/b", true, newStat())).toBe(-Errno.NOENT)
})

test("an open file without a name keeps its contents on disk until it is closed", () => {
  const { store, disk } = volume()
  const h = store.open("/gone", NEW, 0o644)
  expect(store.write(h, new Uint8Array(100 * PAGE).fill(7), 0)).toBe(100 * PAGE)
  expect(store.sync()).toBe(0)
  expect(store.unlink("/gone")).toBe(0)
  expect(store.sync()).toBe(0)
  // Push it out of memory, and give its blocks every chance to be used again.
  for (let i = 0; i < 40; i++) {
    expect(put(store, `/other-${i % 4}`, 60, i)).toBe(60 * PAGE)
    expect(store.sync()).toBe(0)
  }
  const into = new Uint8Array(100 * PAGE)
  expect(store.read(h, into, 0)).toBe(100 * PAGE)
  expect(into.every((b) => b === 7)).toBe(true)
  expect(checkDisk(store, disk)).toEqual([])
  store.close(h)
  store.sync()
  expect(contents(disk)).toBe(4 * 60)
})

test("a page that is needed during a large commit comes before the commit is done", () => {
  const { store, disk, file } = volume(new MemoryFile(), { ...SIZES, pages: 2048 })
  put(store, "/cold", 2, 9)
  store.sync()
  // More than fits, so that the first file has to leave memory.
  for (let i = 0; i < 12; i++) {
    expect(put(store, `/filler-${i % 5}`, 400, 1)).toBe(400 * PAGE)
    store.sync()
  }
  put(store, "/large", 700, 3)
  const w = store.w
  const ask = Head.LOADS + 3 * LoadField.WORDS
  const cold = newStat()
  expect(store.stat("/cold", true, cold)).toBe(0)
  // Another Worker asks while the first part of the commit is being written.
  const { write, flush } = MemoryFile.prototype
  file.write = (from, options) => {
    file.write = write
    w.set([cold.row, 0, 2], ask + LoadField.INODE)
    Atomics.store(w, ask + LoadField.STATE, LoadState.ASKED)
    return write.call(file, from, options)
  }
  const loaded = disk.loaded
  const statesAtFlush: number[] = []
  file.flush = () => {
    statesAtFlush.push(w[ask + LoadField.STATE]!)
    flush.call(file)
  }
  expect(store.sync()).toBe(0)
  expect(statesAtFlush[0]).toBe(LoadState.DONE)
  expect(w[ask + LoadField.ERRNO]).toBe(0)
  expect(disk.loaded).toBe(loaded + 2)
  store.loader = undefined
  expect(holds(store, "/cold", 2, 9)).toBe(true)
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
  expect(
    holds(
      volume(
        file.crashed(() => false),
        { ...SIZES, pages: 2048 },
      ).store,
      "/large",
      700,
      3,
    ),
  ).toBe(true)
})

test("damaged contents are an error, not wrong bytes, and hide nothing beside them", () => {
  const first = volume()
  put(first.store, "/a", 4, 1)
  first.store.sync()
  put(first.store, "/b", 1, 2)
  first.store.sync()
  const damaged = first.file.crashed(() => true)
  damaged.data[first.disk.index.blockOf(2, 1) * PAGE + 100]! ^= 1
  const { store } = volume(damaged)
  const h = store.open("/a", OpenFlag.READ, 0)
  const into = new Uint8Array(4 * PAGE)
  expect(store.read(h, into, 0)).toBe(PAGE)
  expect(into.subarray(0, PAGE).every((byte) => byte === 1)).toBe(true)
  expect(store.read(h, into, PAGE)).toBe(-Errno.IO)
  expect(store.read(h, into, 2 * PAGE)).toBe(2 * PAGE)
  expect(holds(store, "/b", 1, 2)).toBe(true)
})

test("a mount refuses a volume whose first blocks are damaged", () => {
  const { store, file } = volume()
  put(store, "/a", 1, 1)
  store.sync()
  const damaged = file.crashed(() => true)
  damaged.data[4 * 3]! ^= 1
  damaged.data[PAGE + 4 * 3]! ^= 1
  let message = ""
  try {
    volume(damaged)
  } catch (error) {
    message = (error as Error).message
  }
  expect(message).toContain("damaged")
})

test("when the disk Worker is gone, waiting ends with an error and memory can still be read", () => {
  const { store, disk } = volume()
  put(store, "/cold", 100, 1)
  store.sync()
  for (let i = 0; i < 8; i++) {
    put(store, "/warm", 100, 2)
    store.sync()
  }
  expect(disk.evicted).toBeGreaterThan(50)
  store.onSync = () => store.waitSync(store.askSync())
  store.loader = { load: () => -Errno.IO, names: () => -Errno.IO }
  // It died with the lock, while a file was open for a change.
  const { w, at } = store
  const { owner } = disk.lock
  Atomics.store(w, Head.LOCK, owner)
  const seq = at.inode + 2 * 32 + 12
  w[seq]!++
  loseDisk(w, at, owner)
  expect(put(store, "/more", 1, 3)).toBe(-Errno.IO)
  expect(store.sync()).toBe(-Errno.IO)
  expect(holds(store, "/warm", 1, 2)).toBe(false)
  const h = store.open("/warm", OpenFlag.READ, 0)
  const into = new Uint8Array(PAGE)
  expect(store.read(h, into, 99 * PAGE)).toBe(PAGE)
  expect(into.every((b) => b === 2)).toBe(true)
  expect(w[seq]! & 1).toBe(0)
})
