/** Volumes in memory that are larger than the page cache: what has no room there is with the disk Worker. */
import { expect, test } from "bun:test"
import { check, checkDisk } from "../files/src/shared/check.ts"
import type { SharedDisk } from "../files/src/shared/disk.ts"
import { loseDisk } from "../files/src/shared/disk-state.ts"
import { Head, layoutOf, PAGE, type Sizes } from "../files/src/shared/layout.ts"
import { SharedStore } from "../files/src/shared/shared-store.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { Errno, newStat, OpenFlag, ROOT_INO } from "../files/src/store.ts"
import { MemoryFile } from "../files/test/memory-file.ts"
import { Volumes } from "./volumes.ts"

const DISK = 9
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const PLACES = 2048
/** Pages that are free enough for the disk Worker to do nothing. */
const HALF = SIZES.pages / 2

interface Lab { readonly store: SharedStore; readonly disk: SharedDisk; readonly file: MemoryFile; readonly volumes: Volumes }
/** A saved volume with another one in memory on `/m`. */
function lab(places = PLACES): Lab {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  const file = new MemoryFile()
  const disk = openVolume(memory, at, DISK, file, places)
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  store.mkdir(ROOT_INO, "/m", 0o755)
  const volumes = new Volumes(store)
  expect(volumes.mount("/m")).toBe(1)
  expect(store.sync()).toBe(0)
  return { store, disk, file, volumes }
}
const pattern = (index: number, seed = 1): Uint8Array => new Uint8Array(new Int32Array(PAGE / 4).fill(Math.imul(index + seed, 0x9e3779b1)).buffer)
/** Pages `from` to `to` of what `pattern` says. */
const pages = (from: number, to: number, seed?: number): Uint8Array => Buffer.concat(Array.from({ length: to - from }, (_, i) => pattern(from + i, seed)))
const rules = ({ store, disk }: Lab): string[] => check(store).concat(checkDisk(store, disk))
/** All that is due for the disk Worker. */
function settle({ disk }: Lab): void {
  while (disk.step());
}
function fill({ store }: Lab, path: string, count: number, seed?: number): number {
  const handle = store.open(ROOT_INO, path, NEW, 0o644)
  for (let index = 0; index < count; index += 16) {
    const part = pages(index, Math.min(count, index + 16), seed)
    const n = store.write(handle, part, index * PAGE)
    if (n === part.length) continue
    store.close(handle)
    return n
  }
  return handle
}
function wrongPages({ store }: Lab, handle: number, count: number, expected: (index: number) => Uint8Array): number[] {
  const into = new Uint8Array(PAGE)
  const all = Array.from({ length: count }, (_, i) => i)
  return all.filter((index) => store.read(handle, into, index * PAGE) !== PAGE || Buffer.compare(into, expected(index)) !== 0)
}

test("a file in memory that is six times as large as the page cache", () => {
  const it = lab()
  const { store, disk, file } = it
  const { flushes } = file
  const COUNT = 1500
  const handle = fill(it, "/m/a", COUNT)
  expect(handle).toBeGreaterThan(0)
  expect(rules(it)).toEqual([])
  expect(disk.memory.places.used).toBeGreaterThan(COUNT - SIZES.pages)
  expect(wrongPages(it, handle, COUNT, pattern)).toEqual([])
  // Half a page in one that is away, a whole one, and several at once.
  expect(store.write(handle, new Uint8Array(100).fill(7), 3 * PAGE + 50)).toBe(100)
  expect(store.write(handle, pattern(4, 2), 4 * PAGE)).toBe(PAGE)
  expect(store.write(handle, pages(700, 716, 3), 700 * PAGE)).toBe(16 * PAGE)
  const changed = (index: number): Uint8Array => {
    if (index === 3) return pattern(3).fill(7, 50, 150)
    if (index === 4) return pattern(4, 2)
    return pattern(index, index >= 700 && index < 716 ? 3 : 1)
  }
  expect(wrongPages(it, handle, COUNT, changed)).toEqual([])
  // All in one call, which cannot have all of its pages in memory at once.
  const all = new Uint8Array(COUNT * PAGE)
  expect(store.read(handle, all, 0)).toBe(all.length)
  expect(Array.from({ length: COUNT }, (_, i) => i).filter((i) => Buffer.compare(all.subarray(i * PAGE, (i + 1) * PAGE), changed(i)) !== 0)).toEqual([])
  expect(rules(it)).toEqual([])
  expect(store.truncate(handle, 10 * PAGE + 5)).toBe(0)
  expect(store.truncate(handle, 12 * PAGE)).toBe(0)
  const cut = (index: number): Uint8Array => (index < 10 ? changed(index) : new Uint8Array(PAGE).fill(0).map((_, i) => (index === 10 && i < 5 ? changed(10)[i]! : 0)))
  expect(wrongPages(it, handle, 12, cut)).toEqual([])
  settle(it)
  expect(rules(it)).toEqual([])
  expect(disk.memory.places.used).toBeLessThan(300)
  store.close(handle)
  // None of this has anything to do with the disk.
  expect(file.flushes).toBe(flushes)
})

test("a full volume in memory says so, can still be overwritten, and gives its memory back", () => {
  const it = lab(512)
  const { store, disk } = it
  const before = store.w[Head.PAGES_LEFT]!
  expect(fill(it, "/m/a", 600)).toBe(-Errno.NOSPC)
  const found = newStat()
  expect(store.stat(ROOT_INO, "/m/a", true, found)).toBe(0)
  const count = found.size / PAGE
  // Its one map counts too.
  expect(count).toBeGreaterThan(512 - 17)
  const handle = store.open(ROOT_INO, "/m/a", OpenFlag.WRITE | OpenFlag.READ, 0)
  const rest = store.open(ROOT_INO, "/m/rest", NEW, 0o644)
  for (let index = 0; store.write(rest, pattern(index), index * PAGE) > 0; index++);
  store.close(rest)
  // The second time they are all in the cache.
  for (let round = 0; round < 2; round++) expect(store.write(handle, pages(0, 16, 5), 0)).toBe(16 * PAGE)
  for (let index = 0; index < count; index += 16) expect(store.write(handle, pages(index, Math.min(count, index + 16), 5), index * PAGE)).toBeGreaterThan(0)
  expect(wrongPages(it, handle, count, (index) => pattern(index, 5))).toEqual([])
  expect(rules(it)).toEqual([])
  store.close(handle)
  store.close(fill(it, "/saved", 100))
  expect(store.unlink(ROOT_INO, "/m/a")).toBe(0)
  expect(store.unlink(ROOT_INO, "/m/rest")).toBe(0)
  settle(it)
  expect(disk.memory.places.used).toBe(0)
  expect(rules(it)).toEqual([])
  store.unlink(ROOT_INO, "/saved")
  expect(store.sync()).toBe(0)
  expect(store.w[Head.PAGES_LEFT]).toBe(before)
})

test("places that nobody names any more are found when there is no other", () => {
  const it = lab(256)
  const { store, disk } = it
  // Seldom enough for the disk Worker not to look by itself.
  for (let round = 0; round < 60; round++) {
    const name = `/m/${round % 6}`
    store.unlink(ROOT_INO, name)
    const handle = fill(it, name, 40, round)
    expect(handle).toBeGreaterThan(0)
    expect(wrongPages(it, handle, 40, (index) => pattern(index, round))).toEqual([])
    store.close(handle)
    expect(disk.memory.places.used).toBeLessThanOrEqual(256)
  }
  expect(rules(it)).toEqual([])
})

test("a full disk, one that fails and a volume that ends leave a large volume in memory as it is", () => {
  const it = lab()
  const { store, disk, file } = it
  file.isDiskFull = true
  const handle = fill(it, "/m/a", 700)
  expect(handle).toBeGreaterThan(0)
  for (let i = 0; i < 200 && store.close(fill(it, `/f${i}`, 16)) === 0; i++);
  expect(store.mkdir(ROOT_INO, "/more", 0o755)).toBe(-Errno.NOSPC)
  expect(wrongPages(it, handle, 700, pattern)).toEqual([])
  const more = fill(it, "/m/b", 700, 2)
  expect(more).toBeGreaterThan(0)
  expect(wrongPages(it, more, 700, (index) => pattern(index, 2))).toEqual([])
  expect(rules(it)).toEqual([])
  loseDisk(store.w, store.at, DISK)
  // As `Files` has it, which asks nobody then.
  store.loader = { load: () => -Errno.IO, names: () => -Errno.IO, room: () => -Errno.IO }
  const into = new Uint8Array(PAGE)
  const answers = Array.from({ length: 700 }, (_, index) => (store.read(handle, into, index * PAGE) === PAGE ? Buffer.compare(into, pattern(index)) : "error"))
  expect(answers.includes("error")).toBe(true)
  expect(answers.filter((answer) => answer !== "error" && answer !== 0)).toEqual([])
  expect(store.unlink(ROOT_INO, "/m/b")).toBe(0)
  expect(disk.memory.places.used).toBeGreaterThan(0)
})

test("maps of files full of holes cannot take the whole cache", () => {
  const it = lab()
  const { store } = it
  let made = 0
  const one = new Uint8Array(1)
  const handle = store.open(ROOT_INO, "/m/holes", NEW, 0o644)
  for (; made < 400 && store.write(handle, one, (1100 + made * 1024) * PAGE) === 1; made++);
  expect(made).toBeGreaterThan(HALF - 4)
  expect(made).toBeLessThan(HALF)
  // Somebody else still gets on.
  const other = fill(it, "/f", 300)
  expect(other).toBeGreaterThan(0)
  expect(wrongPages(it, other, 300, pattern)).toEqual([])
  expect(rules(it)).toEqual([])
  store.close(handle)
  store.unlink(ROOT_INO, "/m/holes")
  settle(it)
  expect(rules(it)).toEqual([])
})

/** The same calls as for a store that has room for everything, while pages leave the cache all the time. */
test.each([1, 2, 3, 4])("random calls on files larger than the cache, seed %d", (seed) => {
  let state = seed * 7919
  const pick = (below: number): number => (state = (state * 48271) % 2147483647) % below
  const it = lab()
  const { store } = it
  const at = layoutOf({ ...SIZES, pages: 8192 })
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  const alone = new SharedStore(memory, at, 1)
  const MOST = 1100
  const name = (): string => `/${"abcde"[pick(5)]}`
  const both = (call: (s: SharedStore, root: string) => number): number => {
    const got = call(store, "/m")
    expect(got).toBe(call(alone, ""))
    return got
  }
  const withFile = (path: string, use: (s: SharedStore, handle: number) => number) => (s: SharedStore, root: string): number => {
    const handle = s.open(ROOT_INO, root + path, NEW, 0o644)
    const result = use(s, handle)
    s.close(handle)
    return result
  }
  const calls: readonly (() => void)[] = [
    () => {
      const bytes = new Uint8Array(1 + pick(40 * PAGE)).fill(1 + pick(255))
      const position = pick(MOST * PAGE)
      both(withFile(name(), (s, handle) => s.write(handle, bytes, position)))
    },
    () => {
      const [first, second] = [new Uint8Array(1 + pick(90 * PAGE)), pick(MOST * PAGE)]
      const other = first.slice()
      const path = name()
      both(withFile(path, (s, handle) => s.read(handle, s === store ? first : other, second)))
      expect(Buffer.compare(first, other)).toBe(0)
    },
    () => {
      const size = pick(MOST * PAGE)
      both(withFile(name(), (s, handle) => s.truncate(handle, size)))
    },
    () => {
      const path = name()
      both((s, root) => s.unlink(ROOT_INO, root + path))
    },
    () => {
      const [from, to] = [name(), name()]
      both((s, root) => s.rename(ROOT_INO, root + from, ROOT_INO, root + to))
    },
    // Somebody else needs the cache, and the disk Worker has a moment.
    () => {
      store.close(fill(it, `/f${pick(3)}`, 100))
      settle(it)
    },
  ]
  for (let i = 0; i < 700; i++) {
    calls[pick(calls.length)]!()
    if (i % 50 === 0) expect([i, rules(it)]).toEqual([i, []])
  }
  expect(it.disk.memory.places.used).toBeGreaterThan(0)
  expect(rules(it)).toEqual([])
  expect(it.volumes.unmount("/m")).toBe(0)
  settle(it)
  expect(it.disk.memory.places.used).toBe(0)
  expect(rules(it)).toEqual([])
})

class Stopped extends Error {}
const DEAD = 2
const NEXT = 3
/** A Worker that stops for good before one of the words it changes. */
class DoomedStore extends SharedStore {
  left = Infinity
  protected override set(address: number, value: number): void {
    if (this.left-- <= 0) throw new Stopped()
    super.set(address, value)
  }
}
const DEATHS: Record<string, (store: SharedStore, handle: number) => number> = {
  "writes one page anew": (s, handle) => s.write(handle, pattern(5, 9), 5 * PAGE),
  "writes over several": (s, handle) => s.write(handle, pages(4, 8, 9), 4 * PAGE),
  "cuts the file": (s, handle) => s.truncate(handle, 2 * PAGE),
}
/** Whoever is ended in the middle has given nothing away, or all of it. */
test.each(Object.keys(DEATHS))("a Worker dies while it %s, and the pages are away", (what) => {
  const COUNT = 60
  let deaths = 0
  for (let steps = 0; ; steps++) {
    const it = lab()
    const { store, disk } = it
    store.close(fill(it, "/m/a", COUNT))
    // Everything of it leaves the cache.
    store.close(fill(it, "/m/b", 500))
    const doomed = new DoomedStore(store.memory, store.at, DEAD)
    doomed.loader = disk.loader
    doomed.onSync = () => disk.commit()
    const handle = doomed.open(ROOT_INO, "/m/a", OpenFlag.READ | OpenFlag.WRITE, 0)
    doomed.left = steps
    try {
      expect(DEATHS[what]!(doomed, handle)).toBeGreaterThanOrEqual(0)
      break
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
    }
    deaths++
    const next = new SharedStore(store.memory, store.at, NEXT)
    next.loader = disk.loader
    next.recover(DEAD)
    expect(rules(it)).toEqual([])
    const again = next.open(ROOT_INO, "/m/a", OpenFlag.READ, 0)
    const wrong = wrongPages({ ...it, store: next }, again, COUNT, pattern)
    // A cut that was over before the end is one too.
    expect([steps, wrong.length === 0 || what === "cuts the file"]).toEqual([steps, true])
    if (wrong.length > 0) expect(wrong).toEqual(Array.from({ length: COUNT - 2 }, (_, i) => i + 2))
    next.close(again)
    next.unlink(ROOT_INO, "/m/a")
    next.unlink(ROOT_INO, "/m/b")
    settle(it)
    expect(disk.memory.places.used).toBe(0)
    expect(rules(it)).toEqual([])
  }
  expect(deaths).toBeGreaterThan(5)
})
