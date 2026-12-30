import { afterAll, expect, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { Head, PAGE } from "../../../kernel/tables/store.ts"
import { newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import { Core } from "../../kernel/core/builds.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { MemoryFile } from "../memory-file.ts"
import { beside, inMemory, mounted } from "../mounted.ts"
import { put } from "../one-value.ts"
import type { Programs } from "../programs.ts"

const core = await chooseForFile(afterAll)

const FEW = { inodes: 32, pages: 64 }

test("creating and replacing files goes on when freed inodes and names wait for a commit", () => {
  const { store, disk } = mounted(new MemoryFile(), FEW)
  store.loader = undefined
  for (let i = 0; i < 2000; i++) {
    const h = store.open("/new", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    expect(h).toBeGreaterThan(0)
    expect(store.write(h, new Uint8Array(100).fill(i), 0)).toBe(100)
    expect(store.close(h)).toBe(0)
    expect(store.rename("/new", `/kept-${i % 3}`)).toBe(0)
  }
  expect(check(store)).toEqual([])
  // Without a commit the table really is too small for this.
  expect(disk.commits).toBeGreaterThan(10)
})

test("a full inode table is still an error when nothing waits for a commit", () => {
  const store = inMemory(FEW)
  let made = 0
  while (store.mkdir(`/d${made}`, 0o755) === 0) made++
  expect(made).toBe(30)
  expect(check(store)).toEqual([])
})

const PAGES = 64
/**
 * Pages that a program with many unsaved ones leaves free: four so that one on disk can always come in, four for others,
 * and seven for a step of a write to a volume in memory, which a full disk must not stop.
 */
const LEFT_BY_BUSY = 15
/** A volume with so few pages that files push each other out. A call that fetches without end fails. */
function crowded(
  pages = PAGES,
  file = new MemoryFile(),
): {
  store: Programs
  disk: SharedDisk
  commits: () => number
  loads: (ino?: number) => number
  write: (path: string, pages: number, value: number) => number
} {
  const sizes = { inodes: 64, pages }
  const { store, disk } = mounted(file, sizes)
  const loads: number[] = []
  store.loader = {
    load: (ino, first, count) => {
      if (loads.push(ino) > 1000) throw new Error(`still fetching page ${first}`)
      return disk.load(ino, first, count)
    },
    names: disk.loader.names,
  }
  const write = (path: string, pages: number, value: number): number => {
    const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ, 0o644)
    expect(store.write(h, new Uint8Array(pages * PAGE).fill(value), 0)).toBe(pages * PAGE)
    return h
  }
  return {
    store,
    disk,
    commits: () => disk.commits,
    loads: (ino) => loads.filter((one) => ino === undefined || one === ino).length,
    write,
  }
}

// Filling the same mount makes the last write reach the pages reserved for loads.
test.skipIf(core !== Core.TYPESCRIPT)(
  "a read gets the whole file when unsaved writes reach the reserve for loads",
  () => {
    const { store, commits, write } = crowded()
    const big = write("/big", 40, 1)
    expect(store.sync()).toBe(0)
    write("/other", 20, 2)
    expect(store.sync()).toBe(0)
    write("/unsaved", 28, 3)
    const before = commits()
    const into = new Uint8Array(40 * PAGE + 1)
    expect(store.read(big, into, 0)).toBe(40 * PAGE)
    expect(into.subarray(0, 40 * PAGE).every((b) => b === 1)).toBe(true)
    expect(commits()).toBe(before)
    expect(check(store)).toEqual([])
  },
)

test("a read ends when unsaved pages leave too little room for all of it", () => {
  // Reopen with the file entirely on disk, independent of which pages the first mount evicted.
  const file = new MemoryFile()
  const first = mounted(file, { inodes: 64, pages: 2 * PAGES }).store
  expect(put(first, "/big", 1, 40)).toBe(40 * PAGE)
  expect(put(first, "/other", 2, 20)).toBe(20 * PAGE)
  expect(first.sync()).toBe(0)
  const { store, commits, loads, write } = crowded(PAGES, file)
  const big = store.open("/big", OpenFlag.READ, 0)
  expect(big).toBeGreaterThan(0)
  write("/unsaved", 28, 3)
  const before = commits()
  const into = new Uint8Array(40 * PAGE + 1)
  // TypeScript returns a prefix after READ_TRIES disk waits. Rust completes the read in one call.
  let read = store.read(big, into, 0)
  if (core !== Core.TYPESCRIPT) expect(read).toBe(40 * PAGE)
  expect(read).toBeGreaterThan(0)
  while (read < 40 * PAGE) {
    const more = store.read(big, into.subarray(read), read)
    expect(more).toBeGreaterThan(0)
    read += more
  }
  expect(read).toBe(40 * PAGE)
  expect(store.read(big, into.subarray(read), read)).toBe(0)
  expect(loads()).toBeGreaterThan(0)
  expect(into.subarray(0, 40 * PAGE).every((b) => b === 1)).toBe(true)
  // It did not need a commit: the pages came one after another.
  expect(commits()).toBe(before)
  expect(check(store)).toEqual([])
})

test("a write across two pages on disk ends when unsaved pages take all the room that changes may have", () => {
  const { store, commits, loads, write } = crowded()
  const two = write("/two", 2, 1)
  write("/filler", 60, 2)
  store.sync()
  const before = commits()
  const unsaved = write("/unsaved", 1, 3)
  const page = new Uint8Array(PAGE).fill(3)
  for (let i = 1; i < PAGES && store.w[Head.PAGES_LEFT]! > LEFT_BY_BUSY; i++)
    expect(store.write(unsaved, page, i * PAGE)).toBe(PAGE)
  expect(commits()).toBe(before)
  expect(store.w[Head.PAGES_LEFT]!).toBe(LEFT_BY_BUSY)
  const fetched = loads()
  expect(store.write(two, new Uint8Array(200).fill(4), PAGE - 100)).toBe(200)
  expect(loads()).toBeGreaterThan(fetched)
  const into = new Uint8Array(2 * PAGE)
  expect(store.read(two, into, 0)).toBe(2 * PAGE)
  expect(into.every((b, i) => b === (i >= PAGE - 100 && i < PAGE + 100 ? 4 : 1))).toBe(true)
  expect(check(store)).toEqual([])
})

test("pages in use stay in memory while a program streams far more than fits", () => {
  const { store, disk, loads, write } = crowded(1024)
  const used = write("/used", 4, 1)
  for (let round = 0; round < 60; round++) {
    for (let i = 0; i < 8; i++)
      expect(store.write(used, new Uint8Array(100).fill(round), (i % 4) * PAGE + i)).toBe(100)
    store.close(write(`/stream-${round % 20}`, 200, round))
    if (round % 3 === 0) expect(store.sync()).toBe(0)
  }
  expect(disk.evicted).toBeGreaterThan(5000)
  const stat = newStat()
  expect(store.stat("/used", true, stat)).toBe(0)
  expect(loads(stat.row)).toBe(0)
  // The other files are written over. For that it is enough to look up once where their pages are.
  expect(loads()).toBeLessThanOrEqual(60)
})

const STREAMED = 4000
test.each([
  ["long", 200],
  ["short", 1],
])(
  "a program that streams with %s writes leaves room for the small changes of others",
  (_, pages) => {
    const { store, disk, write } = crowded(1024)
    const other = beside(store)
    other.onSync = () => {
      throw new Error("a small change had to wait")
    }
    write("/small", 1, 1)
    const small = other.open("/small", OpenFlag.WRITE, 0)
    const stream = write("/stream", 1, 1)
    let waits = 0
    store.onSync = () => {
      waits++
      // The busy program found no room. Now another one changes a few pages.
      for (let i = 0; i < 16; i++)
        expect(other.write(small, new Uint8Array(100), i * PAGE)).toBe(100)
      return disk.commit()
    }
    const bytes = new Uint8Array(pages * PAGE).fill(5)
    for (let at = 0; at < STREAMED; at += pages)
      expect(store.write(stream, bytes, at * PAGE)).toBe(bytes.length)
    expect(waits).toBeGreaterThan(2)
    expect(check(store)).toEqual([])
  },
)

const NEEDS_DISK = "needs the disk"
/** Do `work` until this store would have to wait for a commit. False when it had to. */
function untilStuck(store: Programs, work: () => void): boolean {
  store.onSync = () => {
    throw new Error(NEEDS_DISK)
  }
  try {
    work()
    return true
  } catch (error) {
    if ((error as Error).message !== NEEDS_DISK) throw error
    return false
  }
}

test("small changes go on during a long flush while another program writes thousands of small files", () => {
  const file = new MemoryFile()
  const sizes = { inodes: 65_536, pages: 4096 }
  const { store: busy, disk } = mounted(file, sizes)
  busy.loader = undefined
  const small = beside(busy)
  const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
  const pulse = small.open("/pulse", NEW, 0o644)
  let [made, changes] = [0, 0]
  const writeFiles = (): void => {
    for (let i = 0; i < 6000; i++) {
      if (made % 500 === 0) busy.mkdir(`/d${made / 500}`, 0o755)
      const h = busy.open(`/d${Math.floor(made / 500)}/f${made}`, NEW, 0o644)
      if (busy.write(h, new Uint8Array(2048).fill(made), 0) !== 2048) throw new Error("short write")
      busy.close(h)
      made++
    }
  }
  const changeLittle = (): void => {
    for (let i = 0; i < 2000; i++, changes++) {
      small.write(pulse, new Uint8Array(100), (changes * 400) % 40_000)
      small.close(small.open("/pulse-new", NEW, 0o644))
      small.unlink("/pulse-new")
    }
  }
  const stuck: object[] = []
  const { flush } = MemoryFile.prototype
  file.flush = () => {
    untilStuck(busy, writeFiles)
    if (!untilStuck(small, changeLittle))
      stuck.push({
        commit: disk.commits,
        changes,
        made,
        left: small.w[Head.PAGES_LEFT],
        full: small.w[Head.FULL],
        inodes: small.w[Head.INODE_HIGH],
        names: small.w[Head.DENTRY_HIGH],
      })
    flush.call(file)
  }
  for (let i = 0; i < 12; i++) {
    untilStuck(small, changeLittle)
    disk.commit()
  }
  expect(stuck).toEqual([])
  expect(made).toBeGreaterThan(20_000)
  expect(check(busy)).toEqual([])
})

test("a program that writes the same pages again and again needs no more of them", () => {
  const { store, write } = crowded(1024)
  const h = write("/same", 4, 1)
  store.sync()
  store.onSync = () => {
    throw new Error("a commit was needed")
  }
  const left = store.w[Head.PAGES_LEFT]!
  for (let i = 0; i < 2000; i++)
    expect(store.write(h, new Uint8Array(3 * PAGE).fill(i), 100)).toBe(3 * PAGE)
  for (let i = 0; i < 2000; i++) store.close(write("/new-each-time", 2, i))
  expect(left - store.w[Head.PAGES_LEFT]!).toBeLessThan(20)
  expect(check(store)).toEqual([])
  const into = new Uint8Array(3 * PAGE)
  expect(store.read(h, into, 100)).toBe(3 * PAGE)
  expect(into.every((b) => b === (1999 & 255))).toBe(true)
})
