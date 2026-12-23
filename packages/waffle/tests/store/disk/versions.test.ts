import { afterEach, expect, setSystemTime, test } from "bun:test"
import { check, checkDisk } from "../check.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { Item } from "../../../store/disk/items.ts"
import {
  Head,
  InodeField,
  LAST_COOKIE,
  LAST_FILE,
  layoutOf,
  type StoreSizes as Sizes,
  Saved,
  SharedStore,
  StoreErrno as Errno,
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  type StoreStat as Stat,
  Time,
} from "../../kernel/core.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { nsAt, TIME_NOW } from "../../../store/time.ts"
import { MemoryFile } from "../memory-file.ts"

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const at = layoutOf(SIZES)
interface Volume {
  store: SharedStore
  disk: SharedDisk
  file: MemoryFile
}
function volume(file = new MemoryFile()): Volume {
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, 9, file)
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk, file }
}
/** What the next page finds: with `inTree` in the tree, and otherwise in the log after it. */
function mountedAgain({ store, disk, file }: Volume, inTree: boolean): Volume {
  expect(store.sync()).toBe(0)
  if (inTree) {
    disk.checkpointAt = 0
    while (disk.step()) continue
    // Only the flush after this one has the root record in both places.
    expect(store.chmod(ROOT_INO, "/", 0o755)).toBe(0)
    expect(store.sync()).toBe(0)
  }
  expect(disk.checkpoints).toBe(inTree ? 1 : 0)
  const after = volume(file.crashed(() => false))
  expect(check(after.store)).toEqual([])
  expect(checkDisk(after.store, after.disk)).toEqual([])
  return after
}

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
function put(store: SharedStore, path: string, value = 1): number {
  const h = store.open(ROOT_INO, path, NEW, 0o644)
  if (h < 0) return h
  const n = store.write(h, new Uint8Array(100).fill(value), 0)
  store.close(h)
  return n
}
function setTimes(
  store: SharedStore,
  path: string,
  atime: bigint | undefined,
  mtime: bigint | undefined,
): void {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  expect(store.utimes(h, atime, mtime)).toBe(0)
  store.close(h)
}
function statOf(store: SharedStore, path: string): Stat {
  const stat = newStat()
  expect(store.stat(ROOT_INO, path, true, stat)).toBe(0)
  return stat
}
const timeOf = (store: SharedStore, path: string, time: Time): bigint =>
  nsAt(statOf(store, path).times, time)
const savedWords = ({ disk }: Volume, file: number): number =>
  disk.index.tree.find(file, Item.INODE, 0) ? disk.index.tree.length : -1

afterEach(() => void setSystemTime())

test.each([false, true])(
  "a time comes back to the nanosecond, from memory and from the disk (tree: %p)",
  (inTree) => {
    const first = volume()
    const wanted = [
      1_766_400_000_123_456_789n,
      -1n,
      0n,
      4_294_967_296n,
      -(2n ** 31n) * 1_000_000_000n + 1n,
      9_223_372_036_854_775_807n,
    ]
    for (const [i, ns] of wanted.entries()) {
      put(first.store, `/${i}`)
      setTimes(first.store, `/${i}`, ns, wanted.at(-1 - i))
    }
    for (const { store } of [first, mountedAgain(first, inTree)]) {
      for (const [i, ns] of wanted.entries()) {
        expect(timeOf(store, `/${i}`, Time.ACCESSED)).toBe(ns)
        expect(timeOf(store, `/${i}`, Time.MODIFIED)).toBe(wanted.at(-1 - i)!)
      }
    }
  },
)

test("a time that is not given stays, and the clock is the one that changes have", () => {
  setSystemTime(new Date("2026-05-01T10:00:00.123Z"))
  const { store } = volume()
  put(store, "/a")
  setTimes(store, "/a", 5n, undefined)
  expect(timeOf(store, "/a", Time.ACCESSED)).toBe(5n)
  const now = BigInt(Date.now()) * 1_000_000n
  expect(timeOf(store, "/a", Time.MODIFIED) - now).toBeLessThan(1000n)
  put(store, "/b")
  // In the same millisecond, and still newer than what was written before it.
  setTimes(store, "/a", undefined, TIME_NOW)
  expect(timeOf(store, "/a", Time.ACCESSED)).toBe(5n)
  expect(timeOf(store, "/a", Time.MODIFIED)).toBeGreaterThan(timeOf(store, "/b", Time.MODIFIED))
  expect(timeOf(store, "/a", Time.MODIFIED) - now).toBeLessThan(1000n)
})

test.each([false, true])(
  "every change has a later time than all before it, also after a mount and with a clock that was put back (tree: %p)",
  (inTree) => {
    setSystemTime(new Date("2026-05-01T10:00:00Z"))
    let now = volume()
    const seen = new Set<bigint>()
    let last = 0n
    const changed = (path: string): void => {
      const time = timeOf(now.store, path, Time.CHANGED)
      expect(time).toBeGreaterThan(last)
      expect(seen.has(time)).toBe(false)
      seen.add(time)
      last = time
    }
    const everyChange = (i: number): void => {
      const { store } = now
      put(store, `/a${i}`)
      changed(`/a${i}`)
      put(store, `/a${i}`, 2)
      changed(`/a${i}`)
      store.chmod(ROOT_INO, `/a${i}`, 0o600)
      changed(`/a${i}`)
      store.link(ROOT_INO, `/a${i}`, ROOT_INO, `/b${i}`)
      changed(`/a${i}`)
      store.rename(ROOT_INO, `/b${i}`, ROOT_INO, `/c${i}`)
      changed(`/a${i}`)
      store.unlink(ROOT_INO, `/c${i}`)
      changed(`/a${i}`)
      setTimes(store, `/a${i}`, 1n, 1n)
      changed(`/a${i}`)
      store.mkdir(ROOT_INO, `/d${i}`, 0o755)
      changed(`/d${i}`)
    }
    everyChange(0)
    now = mountedAgain(now, inTree)
    setSystemTime(new Date("2020-01-01T00:00:00Z"))
    everyChange(1)
    // What programs are told as "changed" is what the clock says, and so is what `make` compares.
    put(now.store, "/late")
    expect(timeOf(now.store, "/late", Time.MODIFIED)).toBe(BigInt(Date.now()) * 1_000_000n)
    expect(timeOf(now.store, "/late", Time.CHANGED)).toBeGreaterThan(last)
    now = mountedAgain(now, false)
    everyChange(2)
  },
)

test("a mount knows the latest time also when the log after the tree has none", () => {
  setSystemTime(new Date("2026-05-01T10:00:00Z"))
  const { store, disk, file } = volume()
  const h = store.open(ROOT_INO, "/gone", NEW, 0o644)
  expect(store.unlink(ROOT_INO, "/gone")).toBe(0)
  expect(store.sync()).toBe(0)
  disk.checkpointAt = 0
  while (disk.step()) continue
  const latest = timeOf(store, "/", Time.CHANGED)
  // All that this commit says is that the file is gone. With it goes the root record that leads to the tree.
  store.close(h)
  expect(store.sync()).toBe(0)
  setSystemTime(new Date("2020-01-01T00:00:00Z"))
  const after = volume(file.crashed(() => false))
  put(after.store, "/new")
  expect(timeOf(after.store, "/new", Time.CHANGED)).toBeGreaterThan(latest)
})

test.each([false, true])(
  "only new contents change the version of the contents, which no program can set (tree: %p)",
  (inTree) => {
    const first = volume()
    const { store } = first
    for (const path of ["/same", "/other", "/plain"]) put(store, path)
    const before = timeOf(store, "/same", Time.CONTENTS)
    store.chmod(ROOT_INO, "/same", 0o755)
    store.rename(ROOT_INO, "/same", ROOT_INO, "/moved")
    setTimes(store, "/moved", 1n, 1n)
    expect(timeOf(store, "/moved", Time.CONTENTS)).toBe(before)
    // As `cp -p` of another build over a tool leaves it, when both have the same date.
    setTimes(store, "/other", 1n, 1n)
    const old = timeOf(store, "/other", Time.CONTENTS)
    put(store, "/other", 2)
    setTimes(store, "/other", 1n, 1n)
    const changed = timeOf(store, "/other", Time.CONTENTS)
    expect(changed).toBeGreaterThan(old)
    store.mkdir(ROOT_INO, "/directory", 0o755)
    expect(timeOf(store, "/directory", Time.CONTENTS)).toBe(0n)
    const plain = timeOf(store, "/plain", Time.CONTENTS)
    expect(plain).toBe(timeOf(store, "/plain", Time.MODIFIED))
    const after = mountedAgain(first, inTree)
    expect(timeOf(after.store, "/moved", Time.CONTENTS)).toBe(before)
    expect(timeOf(after.store, "/other", Time.CONTENTS)).toBe(changed)
    expect(timeOf(after.store, "/plain", Time.CONTENTS)).toBe(plain)
    expect(timeOf(after.store, "/directory", Time.CONTENTS)).toBe(0n)
    // It costs two words only where it says something.
    expect(savedWords(after, statOf(after.store, "/plain").ino)).toBe(Saved.UID)
    expect(savedWords(after, statOf(after.store, "/other").ino)).toBe(Saved.CONTENTS + 2)
  },
)

test.each([false, true])("no file gets a number that another one had (tree: %p)", (inTree) => {
  let now = volume()
  const seen = new Set<number>([ROOT_INO])
  const make = (path: string): void => {
    put(now.store, path)
    const { ino } = statOf(now.store, path)
    expect(seen.has(ino)).toBe(false)
    seen.add(ino)
  }
  for (let round = 0; round < 3; round++) {
    make(`/kept${round}`)
    for (let i = 0; i < 5; i++) make(`/gone${i}`)
    now.store.mkdir(ROOT_INO, "/directory", 0o755)
    seen.add(statOf(now.store, "/directory").ino)
    // One that no commit had was never in the volume, and its number is free again after a mount.
    expect(now.store.sync()).toBe(0)
    for (let i = 0; i < 5; i++) expect(now.store.unlink(ROOT_INO, `/gone${i}`)).toBe(0)
    expect(now.store.rmdir(ROOT_INO, "/directory")).toBe(0)
    const old = now
    now = mountedAgain(now, inTree)
    expect(now.disk.index.nextFile).toBe(old.disk.index.nextFile)
  }
  // Rows are used again, or the table would be full by now.
  for (let i = 0; i < 2 * SIZES.inodes; i++) {
    make("/again")
    expect(now.store.unlink(ROOT_INO, "/again")).toBe(0)
    if (i % 100 === 0) expect(now.store.sync()).toBe(0)
  }
})

test("when all numbers have been given, a volume takes no new files, and everything else goes on", () => {
  const first = volume()
  const { store } = first
  put(store, "/old")
  store.w[Head.NEXT_FILE] = LAST_FILE
  expect(put(store, "/last")).toBe(100)
  expect(statOf(store, "/last").ino).toBe(LAST_FILE)
  expect(put(store, "/new")).toBe(-Errno.NOSPC)
  expect(store.mkdir(ROOT_INO, "/new", 0o755)).toBe(-Errno.NOSPC)
  expect(put(store, "/old", 2)).toBe(100)
  expect(store.rename(ROOT_INO, "/old", ROOT_INO, "/last")).toBe(0)
  const { store: after } = mountedAgain(first, true)
  expect(put(after, "/new")).toBe(-Errno.NOSPC)
  expect(put(after, "/last", 3)).toBe(100)
})

test("a name that is given again is another one, and a directory that has no more of them says so", () => {
  const first = volume()
  const { store } = first
  const cookies = new Set<number>()
  const isNew = (name: string): void => {
    const h = store.open(ROOT_INO, "/", OpenFlag.READ, 0)
    store.readdir(h, 0, (found, _ino, _type, cookie) => {
      if (found !== name) return true
      expect(cookies.has(cookie)).toBe(false)
      cookies.add(cookie)
      return true
    })
    store.close(h)
  }
  put(store, "/a")
  isNew("a")
  store.unlink(ROOT_INO, "/a")
  put(store, "/a")
  isNew("a")
  put(store, "/b")
  isNew("b")
  store.rename(ROOT_INO, "/b", ROOT_INO, "/a")
  isNew("a")
  expect(cookies.size).toBe(4)
  const { row } = statOf(store, "/")
  store.w[at.inode + row * InodeField.WORDS + InodeField.COOKIE] = LAST_COOKIE
  put(store, "/last")
  expect(put(store, "/more")).toBe(-Errno.NOSPC)
  expect(store.rename(ROOT_INO, "/a", ROOT_INO, "/more")).toBe(-Errno.NOSPC)
  expect(statOf(store, "/a").type).toBe(FileType.FILE)
  expect(store.unlink(ROOT_INO, "/last")).toBe(0)
  mountedAgain(first, false)
})
