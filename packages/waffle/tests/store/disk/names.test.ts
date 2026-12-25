import { expect, test } from "bun:test"
import {
  check,
  checkDisk,
  fileAt,
  Head,
  type StoreSizes as Sizes,
  stayBit,
  stayWord,
  type SharedStore,
  DentryField,
  StoreErrno as Errno,
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
} from "../../kernel/core.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"

/** A volume with more names than the tables in memory have room for. */

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const FEW: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const MANY: Sizes = { ...FEW, inodes: 16384, dentries: 32768 }
const LONG = "a-name-that-does-not-fit-into-one-slot-of-the-table-".repeat(2)

function put(store: SharedStore, path: string, value: number): void {
  const h = store.open(ROOT_INO, path, NEW, 0o644)
  expect(h).toBeGreaterThan(0)
  expect(store.write(h, new Uint8Array(100).fill(value), 0)).toBe(100)
  store.close(h)
}
function look(store: SharedStore, path: string): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(1)
  const n = store.read(h, into, 0)
  store.close(h)
  return n === 1 ? into[0]! : n
}
function namesIn(store: SharedStore, path: string): string[] {
  const h = store.open(ROOT_INO, path, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  expect(h).toBeGreaterThan(0)
  const names: string[] = []
  expect(store.readdir(h, 2, (name) => names.push(name) > 0)).toBe(0)
  store.close(h)
  return names
}
function isSound(store: SharedStore, disk: SharedDisk): void {
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
}

test("a program sees every file of a volume that has twenty times as many as fit in memory", () => {
  const file = new MemoryFile()
  const first = mounted(file, FEW)
  const nameOf = (i: number): string => (i % 7 === 0 ? `${LONG}${i}` : `f${i}`)
  /** The numbers of the files in directory `d`, after a look into each. */
  const numbersIn = (store: SharedStore, d: number): number[] =>
    Array.from({ length: 50 }, (_, i) => {
      const stat = newStat()
      const path = `/d${d}/${i % 2 === 0 ? "" : "deep/"}${nameOf(i)}`
      expect(look(store, path)).toBe((d + i) & 0xff)
      expect(store.stat(ROOT_INO, path, true, stat)).toBe(0)
      return stat.ino
    })
  for (let d = 0; d < 100; d++) {
    expect(first.store.mkdir(ROOT_INO, `/d${d}`, 0o755)).toBe(0)
    expect(first.store.mkdir(ROOT_INO, `/d${d}/deep`, 0o755)).toBe(0)
    for (let i = 0; i < 50; i++)
      put(first.store, `/d${d}/${i % 2 === 0 ? "" : "deep/"}${nameOf(i)}`, (d + i) & 0xff)
  }
  expect(first.store.sync()).toBe(0)
  isSound(first.store, first.disk)
  for (const { store, disk } of [first, mounted(file, FEW)]) {
    const numbers = new Set<number>()
    for (let turn = 0; turn < 2; turn++) {
      expect(namesIn(store, "/")).toEqual(Array.from({ length: 100 }, (_, d) => `d${d}`))
      for (let d = 0; d < 100; d++) {
        expect(namesIn(store, `/d${d}`)).toEqual([
          "deep",
          ...Array.from({ length: 25 }, (_, i) => nameOf(i * 2)),
        ])
        numbersIn(store, d).forEach((ino) => numbers.add(ino))
        expect(look(store, `/d${d}/deep/nothing`)).toBe(-Errno.NOENT)
      }
      isSound(store, disk)
    }
    // Also while its row changes, a file keeps its number.
    expect(numbers.size).toBe(5000)
    expect(disk.names.evicted).toBeGreaterThan(200)
    expect(store.w[Head.INODE_HIGH]).toBeLessThanOrEqual(FEW.inodes)
  }
})

test("a file is opened by the name that was asked for, also when that came from the disk", () => {
  const file = new MemoryFile()
  const first = mounted(file, FEW)
  for (const d of ["a", "b", "c"]) expect(first.store.mkdir(ROOT_INO, `/${d}`, 0o755)).toBe(0)
  put(first.store, "/a/one", 1)
  expect(first.store.link(ROOT_INO, "/a/one", ROOT_INO, `/b/${LONG}`)).toBe(0)
  expect(first.store.sync()).toBe(0)
  const { store, disk } = mounted(file, FEW)
  const directory = (path: string): number => {
    const stat = newStat()
    expect(store.stat(ROOT_INO, path, true, stat)).toBe(0)
    return stat.row
  }
  const parentOf = (handle: number): number => {
    const entry = store.entryOfOpen(handle)
    expect(store.isNameOf(entry, store.inoOf(handle))).toBe(true)
    return store.w[store.at.dentry + entry * DentryField.WORDS + DentryField.PARENT]!
  }
  const two = store.open(ROOT_INO, `/b/${LONG}`, OpenFlag.READ, 0)
  const one = store.open(ROOT_INO, "/a/one", OpenFlag.READ, 0)
  // Enough to push out every directory that nobody uses.
  for (let i = 0; i < 240; i++) put(store, `/c/${i}`, 0)
  expect(store.sync()).toBe(0)
  expect(parentOf(two)).toBe(directory("/b"))
  expect(parentOf(one)).toBe(directory("/a"))
  store.close(one)
  store.close(two)
  isSound(store, disk)
})

test("a file with names in two directories is one file, whichever of them is in memory", () => {
  const { store, disk } = mounted(new MemoryFile(), FEW)
  for (const d of ["a", "b", "c", "d"]) expect(store.mkdir(ROOT_INO, `/${d}`, 0o755)).toBe(0)
  put(store, "/a/x", 1)
  const stat = newStat()
  const others = (from: string): void => {
    // Enough to push out every directory that nobody uses.
    for (let i = 0; i < 240; i++) put(store, `/${from}/${i}`, 0)
    expect(store.sync()).toBe(0)
    for (let i = 0; i < 240; i++) expect(store.unlink(ROOT_INO, `/${from}/${i}`)).toBe(0)
    expect(store.sync()).toBe(0)
  }
  // Not saved yet when the first directory could go.
  expect(store.sync()).toBe(0)
  expect(store.link(ROOT_INO, "/a/x", ROOT_INO, "/b/y")).toBe(0)
  for (let turn = 0; turn < 3; turn++) {
    others("c")
    put(store, "/a/x", 10 + turn)
    others("d")
    expect(look(store, "/b/y")).toBe(10 + turn)
    expect(store.stat(ROOT_INO, "/b/y", true, stat)).toBe(0)
    expect(stat.nlink).toBe(2)
    isSound(store, disk)
  }
  const { ino } = stat
  others("c")
  expect(store.unlink(ROOT_INO, "/a/x")).toBe(0)
  others("d")
  expect(look(store, "/b/y")).toBe(12)
  expect(store.stat(ROOT_INO, "/b/y", true, stat)).toBe(0)
  expect([stat.ino, stat.nlink]).toEqual([ino, 1])
  expect(store.unlink(ROOT_INO, "/b/y")).toBe(0)
  others("c")
  isSound(store, disk)
  expect(disk.names.evicted).toBeGreaterThan(5)
})

test("a file with two names in one directory stays as long as somebody has it open", () => {
  const { store, disk } = mounted(new MemoryFile(), FEW)
  for (const dir of ["/a", "/c"]) expect(store.mkdir(ROOT_INO, dir, 0o755)).toBe(0)
  put(store, "/a/x", 1)
  expect(store.link(ROOT_INO, "/a/x", ROOT_INO, "/a/y")).toBe(0)
  const open = store.open(ROOT_INO, "/a/x", OpenFlag.WRITE, 0)
  expect(open).toBeGreaterThan(0)
  // With the table full of others, whatever nobody needs leaves.
  for (let i = 0; i < 240; i++) put(store, `/c/${i}`, 3)
  expect(store.sync()).toBe(0)
  for (let i = 0; i < 240; i++) expect(store.unlink(ROOT_INO, `/c/${i}`)).toBe(0)
  expect(store.sync()).toBe(0)
  expect(store.write(open, new Uint8Array(100).fill(2), 0)).toBe(100)
  store.close(open)
  expect(look(store, "/a/y")).toBe(2)
  expect(store.sync()).toBe(0)
  isSound(store, disk)
})

test("a file that somebody knows by its row keeps it, and loses it when nobody does", () => {
  const { store, disk } = mounted(new MemoryFile(), FEW)
  for (const d of ["a", "b", "c"]) expect(store.mkdir(ROOT_INO, `/${d}`, 0o755)).toBe(0)
  for (const name of ["a/known", "b/other"]) put(store, `/${name}`, 1)
  const stat = newStat()
  const rowOf = (path: string): { row: number; file: number } => {
    expect(store.stat(ROOT_INO, path, true, stat)).toBe(0)
    return { row: stat.row, file: stat.ino }
  }
  const others = (): void => {
    for (let i = 0; i < 240; i++) put(store, `/c/${i}`, 0)
    expect(store.sync()).toBe(0)
    for (let i = 0; i < 240; i++) expect(store.unlink(ROOT_INO, `/c/${i}`)).toBe(0)
    expect(store.sync()).toBe(0)
  }
  const [known, other] = [rowOf("/a/known"), rowOf("/b/other")]
  const isThere = ({ row, file }: typeof known): boolean => fileAt(store.w, store.at, row) === file
  store.w[stayWord(store.at, known.row)]! |= stayBit(known.row)
  for (let turn = 0; turn < 3; turn++) others()
  expect([isThere(known), isThere(other)]).toEqual([true, false])
  isSound(store, disk)
  store.w[stayWord(store.at, known.row)]! &= ~stayBit(known.row)
  for (let turn = 0; turn < 3; turn++) others()
  expect(isThere(known)).toBe(false)
  expect(look(store, "/a/known")).toBe(1)
  isSound(store, disk)
})

test("a directory with more names than the table is an error for whoever needs it, and for nobody else", () => {
  const file = new MemoryFile()
  const whole = mounted(file, MANY)
  expect(whole.store.mkdir(ROOT_INO, "/large", 0o755)).toBe(0)
  expect(whole.store.mkdir(ROOT_INO, "/small", 0o755)).toBe(0)
  for (let i = 0; i < 1000; i++) put(whole.store, `/large/${i}`, 1)
  put(whole.store, "/small/x", 7)
  expect(whole.store.sync()).toBe(0)
  const { store, disk } = mounted(file, FEW)
  const stat = newStat()
  expect(look(store, "/large/5")).toBe(-Errno.NOMEM)
  expect(store.stat(ROOT_INO, "/large", true, stat)).toBe(0)
  expect(stat.type).toBe(FileType.DIR)
  expect(store.rmdir(ROOT_INO, "/large")).toBe(-Errno.NOTEMPTY)
  expect(store.rename(ROOT_INO, "/large", ROOT_INO, "/small/large")).toBe(0)
  expect(look(store, "/small/x")).toBe(7)
  expect(look(store, "/small/large/5")).toBe(-Errno.NOMEM)
  expect(store.sync()).toBe(0)
  isSound(store, disk)
  const again = mounted(file, MANY)
  expect(namesIn(again.store, "/small/large").length).toBe(1000)
  isSound(again.store, again.disk)
})

test("the directory above a removed one is there only as long as it is itself", () => {
  const { store } = mounted(new MemoryFile(), FEW)
  const stat = newStat()
  expect(store.mkdir(ROOT_INO, "/up", 0o755)).toBe(0)
  expect(store.mkdir(ROOT_INO, "/up/here", 0o755)).toBe(0)
  expect(store.stat(ROOT_INO, "/up", true, stat)).toBe(0)
  const up = stat.ino
  const here = store.open(ROOT_INO, "/up/here", OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  const row = store.inoOf(here)
  expect(store.rmdir(ROOT_INO, "/up/here")).toBe(0)
  expect(store.stat(row, "..", true, stat)).toBe(0)
  expect(stat.ino).toBe(up)
  expect(store.rmdir(ROOT_INO, "/up")).toBe(0)
  expect(store.sync()).toBe(0)
  // Whatever gets its row now is not above anything.
  for (let i = 0; i < 20; i++) expect(store.mkdir(ROOT_INO, `/other${i}`, 0o755)).toBe(0)
  expect(store.stat(row, "..", true, stat)).toBe(0)
  expect(stat.nlink).toBe(0)
  expect(store.mkdir(row, "../new", 0o755)).toBe(-Errno.NOENT)
  expect(store.rename(ROOT_INO, "/other1", row, "moved")).toBe(-Errno.NOENT)
  store.close(here)
  expect(check(store)).toEqual([])
})
