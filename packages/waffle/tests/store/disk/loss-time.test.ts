import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { lostSince } from "../../../store/disk/disk-hold.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { msAt } from "../../../store/time.ts"
import { newStat, OpenFlag, Errno } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { SIZES } from "../disk-day.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"
import { UnreadFile } from "../unread-file.ts"

await chooseForFile(afterAll)
afterEach(() => void setSystemTime())

const START = Date.UTC(2026, 11, 25)
const VALUE = 7
const SECOND = 1000

function numberOf({ store }: Mounted, path: string): number {
  const stat = newStat()
  expect(store.stat(path, true, stat)).toBe(0)
  return stat.ino
}

/** One file per commit, each at a different time even on a fast clock. */
function save(tab: Mounted, path: string, pages = 1) {
  const { store, disk } = tab
  const { segment, at, group } = disk.log.place
  setSystemTime(START + (group + 1) * SECOND)
  expect(put(store, path, VALUE, pages)).toBe(pages * PAGE)
  expect(store.sync()).toBe(0)
  const ino = numberOf(tab, path)
  const log = segment * SEGMENT_BLOCKS + at / PAGE
  return { ino, log, block: disk.index.blockOf(ino, 0), time: msAt(disk.index.latest, 0) }
}

function saved() {
  setSystemTime(START)
  const file = new MemoryFile()
  const tab = mounted(file, SIZES)
  save(tab, "/a")
  const b = save(tab, "/b")
  const c = save(tab, "/c")
  return { file, tab, b, c }
}

function expectUnreadable(store: Mounted["store"], path: string): void {
  const handle = store.open(path, OpenFlag.READ, 0)
  expect(handle).toBeGreaterThan(0)
  expect(store.read(handle, new Uint8Array(PAGE), 0)).toBe(-Errno.IO)
  expect(store.close(handle)).toBe(0)
}

function lose(file: MemoryFile, block: number): void {
  file.write(new Uint8Array(PAGE), { at: block * PAGE })
}

test("the last commit before a gap lacks contents and a later commit is missing", () => {
  const { file, tab, b, c } = saved()
  const d = save(tab, "/d")
  save(tab, "/e")
  lose(file, c.block)
  lose(file, d.log)
  const { store } = mounted(file, SIZES)
  expectUnreadable(store, "/c")
  expect(valueOf(store, "/d")).toBe(-Errno.NOENT)
  expect(lostSince(store.w)).toBe(b.time)
})

test("the commit before a skipped one lacks contents and the following log is gone", () => {
  const { file, tab, b, c } = saved()
  const d = save(tab, "/d")
  const e = save(tab, "/e")
  // Only /d's log proves that /c was saved. The mount leaves /d out.
  lose(file, c.block)
  lose(file, d.block)
  lose(file, e.log)
  const { store } = mounted(file, SIZES)
  expectUnreadable(store, "/c")
  expect(valueOf(store, "/d")).toBe(-Errno.NOENT)
  expect(lostSince(store.w)).toBe(b.time)
})

test.each([0, 1])("an unreadable last save and root record %i give the earlier time", (slot) => {
  const { file, b, c } = saved()
  const device = new UnreadFile(file)
  device.unread.set(slot, Infinity).set(c.block, Infinity)
  const { store, disk } = mounted(device, SIZES)
  expect(store.stat("/c", true, newStat())).toBe(0)
  expect(lostSince(store.w)).toBe(b.time)
  const warnings: number[] = []
  disk.onDoubt = () => void warnings.push(lostSince(store.w)!)
  expect(put(store, "/d", VALUE)).toBe(PAGE)
  expect(store.sync()).toBe(0)
  expect([warnings, lostSince(store.w)]).toEqual([[], b.time])
})

test("a skipped commit still leaves a warning for an unreadable block of the preceding save", () => {
  const { file, tab, b, c } = saved()
  const d = save(tab, "/d")
  lose(file, d.block)
  const device = new UnreadFile(file)
  device.unread.set(c.block, Infinity)
  const { store, disk } = mounted(device, SIZES)
  expect(valueOf(store, "/d")).toBe(-Errno.NOENT)
  expectUnreadable(store, "/c")
  expect(disk.loss).toBeUndefined()
  const atStart = lostSince(store.w)
  expect(put(store, "/more", VALUE)).toBe(PAGE)
  expect(store.sync()).toBe(0)
  expectUnreadable(store, "/c")
  expect([atStart, lostSince(store.w)]).toEqual([b.time, b.time])
})

function skipWithUnreadPage(file: MemoryFile): UnreadFile {
  // Two runs in one commit. The first has an unreadable page, the second a damaged one.
  const tab = mounted(file, { ...SIZES, pages: 4 * SEGMENT_BLOCKS })
  const pages = SEGMENT_BLOCKS + 1
  const d = save(tab, "/d", pages)
  const blocks = Array.from({ length: pages }, (_, i) => tab.disk.index.blockOf(d.ino, i))
  const device = new UnreadFile(file)
  device.unread.set(Math.min(...blocks), Infinity)
  lose(device, Math.max(...blocks))
  return device
}

test("a skipped first commit has no earlier contents to warn about", () => {
  setSystemTime(START)
  const file = new MemoryFile()
  const device = skipWithUnreadPage(file)
  const { store } = mounted(device, SIZES)
  expect(valueOf(store, "/d")).toBe(-Errno.NOENT)
  expect(lostSince(store.w)).toBeUndefined()
})

test("an unreadable page in a skipped commit does not move the warning before an intact save", () => {
  const { file, c } = saved()
  const device = skipWithUnreadPage(file)
  device.unread.set(0, Infinity)
  const { store } = mounted(device, SIZES)
  expect(valueOf(store, "/c")).toBe(VALUE)
  expect(valueOf(store, "/d")).toBe(-Errno.NOENT)
  expect(lostSince(store.w)).toBe(c.time)
})

test("an unreadable log and one unreadable page of the last commit give the earlier time", () => {
  const { file, tab, c } = saved()
  const d = save(tab, "/d", 3)
  const e = save(tab, "/e")
  const f = save(tab, "/f")
  const device = new UnreadFile(file)
  lose(device, e.log)
  const middle = tab.disk.index.blockOf(d.ino, 1)
  device.unread.set(f.log, Infinity).set(middle, Infinity)
  const next = mounted(device, SIZES)
  expect(numberOf(next, "/d")).toBe(d.ino)
  expect(lostSince(next.store.w)).toBe(c.time)
})

test("an unreadable log after a missing save reserves both file numbers", () => {
  const { file, tab, b, c } = saved()
  const d = save(tab, "/d")
  const device = new UnreadFile(file)
  lose(device, c.log)
  device.unread.set(d.log, Infinity)
  const next = mounted(device, SIZES)
  expect(lostSince(next.store.w)).toBe(b.time)
  expect(put(next.store, "/new", VALUE)).toBe(PAGE)
  expect(numberOf(next, "/new")).toBeGreaterThan(Math.max(c.ino, d.ino))
})

test("a loss in the first commit still leaves the other files of that commit", () => {
  setSystemTime(START)
  const file = new MemoryFile()
  const tab = mounted(file, SIZES)
  expect(put(tab.store, "/other", VALUE)).toBe(PAGE)
  const a = save(tab, "/a")
  expect(mounted(file, SIZES).store.sync()).toBe(0)
  expect(readRoots(file)[0]![R.LOG_SAVED]).toBe(tab.disk.log.group)
  lose(file, a.block)
  const { store } = mounted(file, SIZES)
  expect(valueOf(store, "/other")).toBe(VALUE)
  expectUnreadable(store, "/a")
  expect(lostSince(store.w)).toBe(0)
})
