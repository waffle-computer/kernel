/**
 * What a new page finds after a crash at any step of a save, or on a file with one damaged byte. A crash here loses, keeps
 * or mixes what was written since the last flush.
 */
import { afterAll, expect, test } from "bun:test"
import { newStat, OpenFlag, Errno } from "../../kernel/tables/files.ts"
import { PAGE } from "../../kernel/tables/store.ts"
import { chooseForFile } from "../kernel/scene.ts"
import { Trouble, VolumeError } from "../../store/disk/damage.ts"
import { MemoryFile, SECTOR } from "./memory-file.ts"
import { type Mounted, mounted, type Sizes } from "./mounted.ts"
import { put, valueOf } from "./one-value.ts"
import type { Programs } from "./programs.ts"

await chooseForFile(afterAll)

const SIZES: Sizes = { inodes: 256, pages: 256 }
const PAGES = 3
/** What is given up may stay for some more saves, because a power cut can take the last few back. It is free after this many. */
const SAVES_MOST = 8
/** Which sectors of a save made it. */
const LEFT: readonly ((sector: number) => boolean)[] = [
  () => false,
  () => true,
  (sector) => sector % 2 === 0,
  (sector) => sector % 2 === 1,
]
/** The file as a crash leaves it, for each step of what `work` writes. */
function crashesOf(file: MemoryFile, work: () => void): MemoryFile[] {
  const found: MemoryFile[] = []
  const look = (): void => void found.push(...LEFT.map((keep) => file.crashed(keep)))
  const { write, flush } = file
  file.write = (from, options) => {
    const count = write.call(file, from, options)
    look()
    return count
  }
  file.flush = () => {
    look()
    flush.call(file)
    look()
  }
  work()
  file.write = write
  file.flush = flush
  return found
}
const isThere = (store: Programs, path: string): boolean => store.stat(path, true, newStat()) === 0
const fresh = (): Mounted & { readonly file: MemoryFile } => {
  const file = new MemoryFile()
  return { file, ...mounted(file, SIZES) }
}

test("a crash while a file takes the name of another leaves the old one or the new one", () => {
  const { file, store } = fresh()
  put(store, "/name", 1, PAGES)
  expect(store.sync()).toBe(0)
  const crashes = crashesOf(file, () => {
    put(store, "/new", 2, PAGES)
    expect(store.rename("/new", "/name")).toBe(0)
    expect(store.sync()).toBe(0)
  })
  const seen = crashes.map((crash) => {
    const found = mounted(crash, SIZES).store
    expect(isThere(found, "/new")).toBe(false)
    return valueOf(found, "/name")
  })
  // Both happen, or no crash was in the middle.
  expect(new Set(seen)).toEqual(new Set([1, 2]))
  expect(seen.at(-1)).toBe(2)
})

test("a file that was deleted while a program had it open costs no room after a crash", () => {
  const { file, store, disk } = fresh()
  put(store, "/stays", 1, PAGES)
  expect(store.sync()).toBe(0)
  const before = disk.space.contents
  for (let round = 0; round < 20; round++) {
    put(store, `/gone${round}`, 2, PAGES)
    expect(store.open(`/gone${round}`, OpenFlag.READ, 0)).toBeGreaterThan(0)
  }
  expect(store.sync()).toBe(0)
  for (let round = 0; round < 20; round++) expect(store.unlink(`/gone${round}`)).toBe(0)
  expect(store.sync()).toBe(0)
  // They are open, so their contents still are there.
  expect(disk.space.contents).toBeGreaterThanOrEqual(before + 20 * PAGES)
  const next = mounted(
    file.crashed(() => false),
    SIZES,
  )
  // With no room for more, the next page can still open it and make room of what they had.
  for (let save = 0; save < SAVES_MOST; save++) {
    expect(put(next.store, "/after", 3 + save)).toBe(PAGE)
    expect(next.store.sync()).toBe(0)
  }
  expect(next.disk.space.contents).toBeLessThan(before + 20 * PAGES)
  expect(valueOf(next.store, "/stays")).toBe(1)
})

test("a start that cannot read says so and changes nothing, and the next one has everything", () => {
  const { file, store } = fresh()
  put(store, "/a", 1, PAGES)
  expect(store.sync()).toBe(0)
  put(store, "/b", 2, PAGES)
  expect(store.sync()).toBe(0)
  const start = file.crashed(() => true)
  const before = Bun.hash(start.data)
  const failed: string[] = []
  /** Each read of a start in turn. */
  for (let bad = 0; ; bad++) {
    const one = new MemoryFile(start)
    let reads = 0
    one.read = (into, options) => {
      if (reads++ === bad) throw new DOMException("the device fails", "UnknownError")
      return MemoryFile.prototype.read.call(one, into, options)
    }
    let error: unknown
    try {
      mounted(one, SIZES)
    } catch (thrown) {
      error = thrown
    }
    if (reads <= bad) break
    one.read = MemoryFile.prototype.read
    // It is not called damaged, or a page would offer to erase it.
    if (error !== undefined) {
      failed.push((error as Error).message)
      expect(error).not.toBeInstanceOf(VolumeError)
      expect(Bun.hash(one.data)).toBe(before)
    }
    const next = mounted(new MemoryFile(one), SIZES).store
    expect([valueOf(next, "/a"), valueOf(next, "/b")]).toEqual([1, 2])
  }
  // What is read a second time, or stands twice in the file, is no reason to fail.
  expect(failed).toEqual([])
})

test("one damaged byte of a root record is never taken for a later version of the store", () => {
  const { file, store } = fresh()
  put(store, "/a", 1)
  expect(store.sync()).toBe(0)
  const roots = [0, PAGE].flatMap((at) => Array.from({ length: 128 }, (_, byte) => at + byte))
  for (const at of roots) {
    const damaged = new MemoryFile(file)
    damaged.data[at]! ^= 0x10
    damaged.flush()
    let trouble: string | undefined
    try {
      mounted(damaged, SIZES)
    } catch (error) {
      trouble = error instanceof VolumeError ? error.trouble : String(error)
    }
    expect(trouble).not.toBe(Trouble.UNKNOWN_VERSION)
  }
})

test("a write that the browser cuts short is a full disk, and is saved whole later", () => {
  for (const kept of [0, SECTOR, PAGE]) {
    const { file, store } = fresh()
    put(store, "/a", 1, PAGES)
    expect(store.sync()).toBe(0)
    put(store, "/a", 2, PAGES)
    file.write = (from, options) =>
      MemoryFile.prototype.write.call(
        file,
        from.subarray(0, Math.min(kept, from.length - 1)),
        options,
      )
    expect(store.sync()).toBe(-Errno.NOSPC)
    expect(valueOf(store, "/a")).toBe(2)
    file.write = MemoryFile.prototype.write
    const crash = file.crashed(() => true)
    expect(valueOf(mounted(crash, SIZES).store, "/a")).toBe(1)
    expect(store.sync()).toBe(0)
    const next = file.crashed(() => false)
    expect(valueOf(mounted(next, SIZES).store, "/a")).toBe(2)
  }
})
