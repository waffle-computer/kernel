import { fileNow } from "../../../store/clock.ts"
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { Head, InodeField, LAST_COOKIE, LAST_FILE } from "../../../kernel/tables/store.ts"
import { Saved } from "../../../store/log/records.ts"
import {
  Errno,
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  type Stat,
  Time,
} from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { Item } from "../../../store/disk/items.ts"
import { nsAt, nsOf, TIME_NOW } from "../../../store/time.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted, type Sizes } from "../mounted.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

const SIZES: Sizes = { inodes: 256, pages: 256 }
interface Volume extends Mounted {
  readonly file: MemoryFile
}
const volume = (file = new MemoryFile()): Volume => ({ file, ...mounted(file, SIZES) })
/** What the next page finds: with `inTree` in the tree, and otherwise in the log after it. */
function mountedAgain({ store, disk, file }: Volume, inTree: boolean): Volume {
  expect(store.sync()).toBe(0)
  if (inTree) {
    disk.checkpointAt = 0
    while (disk.step()) continue
    // Only the flush after this one has the root record in both places.
    expect(store.chmod("/", 0o755)).toBe(0)
    expect(store.sync()).toBe(0)
  }
  expect(disk.checkpoints).toBe(inTree ? 1 : 0)
  const after = volume(file.crashed(() => false))
  expect(check(after.store)).toEqual([])
  expect(checkDisk(after.store, after.disk)).toEqual([])
  return after
}

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
function put(store: Programs, path: string, value = 1): number {
  const h = store.open(path, NEW, 0o644)
  if (h < 0) return h
  const n = store.write(h, new Uint8Array(100).fill(value), 0)
  store.close(h)
  return n
}
function setTimes(
  store: Programs,
  path: string,
  atime: bigint | undefined,
  mtime: bigint | undefined,
): void {
  const h = store.open(path, OpenFlag.READ, 0)
  expect(store.utimes(h, atime, mtime)).toBe(0)
  store.close(h)
}
function statOf(store: Programs, path: string): Stat {
  const stat = newStat()
  expect(store.stat(path, true, stat)).toBe(0)
  return stat
}
const timeOf = (store: Programs, path: string, time: Time): bigint =>
  nsAt(statOf(store, path).times, time)
/** When its contents changed last. No program is told this. */
function contentsOf(store: Programs, path: string): bigint {
  const row = store.at.inode + statOf(store, path).row * InodeField.WORDS
  return nsAt(store.w, row + InodeField.CONTENTS)
}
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

test("a file is no newer than realtime in a Worker that just missed a tick", async () => {
  const date = Date.UTC(2026, 4, 1)
  setSystemTime(date)
  const { store } = volume()
  const root = timeOf(store, "/", Time.MODIFIED)
  expect(put(store, "/a")).toBe(100)
  const written = timeOf(store, "/a", Time.MODIFIED)
  setTimes(store, "/a", TIME_NOW, TIME_NOW)
  const touched = timeOf(store, "/a", Time.MODIFIED)
  const worker = new Worker(new URL("../slow-realtime.ts", import.meta.url))
  try {
    const readings = await new Promise<readonly [number, number]>((resolve, reject) => {
      worker.onmessage = ({ data }) => resolve(data)
      worker.onerror = reject
      worker.postMessage(date)
    })
    expect(readings).toEqual([date - 2, date - 2])
    expect(root).toBeLessThan(written)
    expect(written).toBeLessThan(touched)
    expect(touched).toBeLessThanOrEqual(nsOf(readings[1]))
  } finally {
    worker.terminate()
  }
})

test("a time that is not given stays, and the clock is the one that changes have", () => {
  setSystemTime(new Date("2026-05-01T10:00:00.123Z"))
  const { store } = volume()
  put(store, "/a")
  setTimes(store, "/a", 5n, undefined)
  expect(timeOf(store, "/a", Time.ACCESSED)).toBe(5n)
  const now = nsOf(fileNow())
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
      store.chmod(`/a${i}`, 0o600)
      changed(`/a${i}`)
      store.link(`/a${i}`, `/b${i}`)
      changed(`/a${i}`)
      store.rename(`/b${i}`, `/c${i}`)
      changed(`/a${i}`)
      store.unlink(`/c${i}`)
      changed(`/a${i}`)
      setTimes(store, `/a${i}`, 1n, 1n)
      changed(`/a${i}`)
      store.mkdir(`/d${i}`, 0o755)
      changed(`/d${i}`)
    }
    everyChange(0)
    now = mountedAgain(now, inTree)
    setSystemTime(new Date("2020-01-01T00:00:00Z"))
    everyChange(1)
    // What programs are told as "changed" is what the clock says, and so is what `make` compares.
    put(now.store, "/late")
    expect(timeOf(now.store, "/late", Time.MODIFIED)).toBe(nsOf(fileNow()))
    expect(timeOf(now.store, "/late", Time.CHANGED)).toBeGreaterThan(last)
    now = mountedAgain(now, false)
    everyChange(2)
  },
)

test("a mount knows the latest time also when the log after the tree has none", () => {
  setSystemTime(new Date("2026-05-01T10:00:00Z"))
  const { store, disk, file } = volume()
  const h = store.open("/gone", NEW, 0o644)
  expect(store.unlink("/gone")).toBe(0)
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
    const before = contentsOf(store, "/same")
    store.chmod("/same", 0o755)
    store.rename("/same", "/moved")
    setTimes(store, "/moved", 1n, 1n)
    expect(contentsOf(store, "/moved")).toBe(before)
    // As `cp -p` of another build over a tool leaves it, when both have the same date.
    setTimes(store, "/other", 1n, 1n)
    const old = contentsOf(store, "/other")
    put(store, "/other", 2)
    setTimes(store, "/other", 1n, 1n)
    const changed = contentsOf(store, "/other")
    expect(changed).toBeGreaterThan(old)
    store.mkdir("/directory", 0o755)
    const plain = contentsOf(store, "/plain")
    expect(plain).toBe(timeOf(store, "/plain", Time.MODIFIED))
    const after = mountedAgain(first, inTree)
    expect(contentsOf(after.store, "/moved")).toBe(before)
    expect(contentsOf(after.store, "/other")).toBe(changed)
    expect(contentsOf(after.store, "/plain")).toBe(plain)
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
    now.store.mkdir("/directory", 0o755)
    seen.add(statOf(now.store, "/directory").ino)
    // One that no commit had was never in the volume, and its number is free again after a mount.
    expect(now.store.sync()).toBe(0)
    for (let i = 0; i < 5; i++) expect(now.store.unlink(`/gone${i}`)).toBe(0)
    expect(now.store.rmdir("/directory")).toBe(0)
    const old = now
    now = mountedAgain(now, inTree)
    expect(now.disk.index.nextFile).toBe(old.disk.index.nextFile)
  }
  // Rows are used again, or the table would be full by now.
  for (let i = 0; i < 2 * SIZES.inodes; i++) {
    make("/again")
    expect(now.store.unlink("/again")).toBe(0)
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
  // A number that no commit had is free again after a mount.
  expect(store.sync()).toBe(0)
  expect(put(store, "/new")).toBe(-Errno.NOSPC)
  expect(store.mkdir("/new", 0o755)).toBe(-Errno.NOSPC)
  expect(put(store, "/old", 2)).toBe(100)
  expect(store.rename("/old", "/last")).toBe(0)
  const { store: after } = mountedAgain(first, true)
  expect(put(after, "/new")).toBe(-Errno.NOSPC)
  expect(put(after, "/last", 3)).toBe(100)
})

test("a name that is given again is another one, and a directory that has no more of them says so", () => {
  const first = volume()
  const { store } = first
  const cookies = new Set<number>()
  const isNew = (name: string): void => {
    const h = store.open("/", OpenFlag.READ, 0)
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
  store.unlink("/a")
  put(store, "/a")
  isNew("a")
  put(store, "/b")
  isNew("b")
  store.rename("/b", "/a")
  isNew("a")
  expect(cookies.size).toBe(4)
  const { row } = statOf(store, "/")
  store.w[store.at.inode + row * InodeField.WORDS + InodeField.COOKIE] = LAST_COOKIE
  put(store, "/last")
  expect(put(store, "/more")).toBe(-Errno.NOSPC)
  expect(store.rename("/a", "/more")).toBe(-Errno.NOSPC)
  expect(statOf(store, "/a").type).toBe(FileType.FILE)
  expect(store.unlink("/last")).toBe(0)
  mountedAgain(first, false)
})
