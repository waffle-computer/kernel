import { afterAll, expect, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { fileAt, Head, stayBit, stayWord } from "../../../kernel/tables/store.ts"
import { Errno, FileType, newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted, type Sizes } from "../mounted.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

/** A volume with more names than the tables in memory have room for. */

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const FEW: Sizes = { inodes: 256, pages: 256 }
const MANY: Sizes = { ...FEW, inodes: 16384 }
const LONG = "a-name-that-does-not-fit-into-one-slot-of-the-table-".repeat(2)

function put(store: Programs, path: string, value: number): void {
  const h = store.open(path, NEW, 0o644)
  expect(h).toBeGreaterThan(0)
  expect(store.write(h, new Uint8Array(100).fill(value), 0)).toBe(100)
  store.close(h)
}
function look(store: Programs, path: string): number {
  const h = store.open(path, OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(1)
  const n = store.read(h, into, 0)
  store.close(h)
  return n === 1 ? into[0]! : n
}
function namesIn(store: Programs, path: string): string[] {
  const h = store.open(path, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  expect(h).toBeGreaterThan(0)
  const names: string[] = []
  expect(store.readdir(h, 2, (name) => names.push(name) > 0)).toBe(0)
  store.close(h)
  return names
}
function isSound(store: Programs, disk: SharedDisk): void {
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
}

test("a program sees every file of a volume that has twenty times as many as fit in memory", () => {
  const file = new MemoryFile()
  const first = mounted(file, FEW)
  const nameOf = (i: number): string => (i % 7 === 0 ? `${LONG}${i}` : `f${i}`)
  /** The numbers of the files in directory `d`, after a look into each. */
  const numbersIn = (store: Programs, d: number): number[] =>
    Array.from({ length: 50 }, (_, i) => {
      const stat = newStat()
      const path = `/d${d}/${i % 2 === 0 ? "" : "deep/"}${nameOf(i)}`
      expect(look(store, path)).toBe((d + i) & 0xff)
      expect(store.stat(path, true, stat)).toBe(0)
      return stat.ino
    })
  for (let d = 0; d < 100; d++) {
    expect(first.store.mkdir(`/d${d}`, 0o755)).toBe(0)
    expect(first.store.mkdir(`/d${d}/deep`, 0o755)).toBe(0)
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

test("a file with names in two directories is one file, whichever of them is in memory", () => {
  const { store, disk } = mounted(new MemoryFile(), FEW)
  for (const d of ["a", "b", "c", "d"]) expect(store.mkdir(`/${d}`, 0o755)).toBe(0)
  put(store, "/a/x", 1)
  const stat = newStat()
  const others = (from: string): void => {
    // Enough to push out every directory that nobody uses.
    for (let i = 0; i < 240; i++) put(store, `/${from}/${i}`, 0)
    expect(store.sync()).toBe(0)
    for (let i = 0; i < 240; i++) expect(store.unlink(`/${from}/${i}`)).toBe(0)
    expect(store.sync()).toBe(0)
  }
  // Not saved yet when the first directory could go.
  expect(store.sync()).toBe(0)
  expect(store.link("/a/x", "/b/y")).toBe(0)
  for (let turn = 0; turn < 3; turn++) {
    others("c")
    put(store, "/a/x", 10 + turn)
    others("d")
    expect(look(store, "/b/y")).toBe(10 + turn)
    expect(store.stat("/b/y", true, stat)).toBe(0)
    expect(stat.nlink).toBe(2)
    isSound(store, disk)
  }
  const { ino } = stat
  others("c")
  expect(store.unlink("/a/x")).toBe(0)
  others("d")
  expect(look(store, "/b/y")).toBe(12)
  expect(store.stat("/b/y", true, stat)).toBe(0)
  expect([stat.ino, stat.nlink]).toEqual([ino, 1])
  expect(store.unlink("/b/y")).toBe(0)
  others("c")
  isSound(store, disk)
  expect(disk.names.evicted).toBeGreaterThan(5)
})

test("a file with two names in one directory stays as long as somebody has it open", () => {
  const { store, disk } = mounted(new MemoryFile(), FEW)
  for (const dir of ["/a", "/c"]) expect(store.mkdir(dir, 0o755)).toBe(0)
  put(store, "/a/x", 1)
  expect(store.link("/a/x", "/a/y")).toBe(0)
  const open = store.open("/a/x", OpenFlag.WRITE, 0)
  expect(open).toBeGreaterThan(0)
  // With the table full of others, whatever nobody needs leaves.
  for (let i = 0; i < 240; i++) put(store, `/c/${i}`, 3)
  expect(store.sync()).toBe(0)
  for (let i = 0; i < 240; i++) expect(store.unlink(`/c/${i}`)).toBe(0)
  expect(store.sync()).toBe(0)
  expect(store.write(open, new Uint8Array(100).fill(2), 0)).toBe(100)
  store.close(open)
  expect(look(store, "/a/y")).toBe(2)
  expect(store.sync()).toBe(0)
  isSound(store, disk)
})

test("a file that somebody knows by its row keeps it, and loses it when nobody does", () => {
  const { store, disk } = mounted(new MemoryFile(), FEW)
  for (const d of ["a", "b", "c"]) expect(store.mkdir(`/${d}`, 0o755)).toBe(0)
  for (const name of ["a/known", "b/other"]) put(store, `/${name}`, 1)
  const stat = newStat()
  const rowOf = (path: string): { row: number; file: number } => {
    expect(store.stat(path, true, stat)).toBe(0)
    return { row: stat.row, file: stat.ino }
  }
  const others = (): void => {
    // Keep the large directory from freeing enough rows all by itself.
    const held: number[] = []
    for (let i = 0; i < 240; i++) {
      const path = `/c/${i}`
      put(store, path, 0)
      const handle = store.open(path, OpenFlag.READ, 0)
      expect(handle).toBeGreaterThan(0)
      held.push(handle)
    }
    expect(store.sync()).toBe(0)
    for (const handle of held) expect(store.close(handle)).toBe(0)
    for (let i = 0; i < 240; i++) expect(store.unlink(`/c/${i}`)).toBe(0)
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

test("a saved directory with more names than rows opens, moves and lists all its names", () => {
  const file = new MemoryFile()
  const whole = mounted(file, MANY)
  expect(whole.store.mkdir("/large", 0o755)).toBe(0)
  expect(whole.store.mkdir("/small", 0o755)).toBe(0)
  for (let i = 0; i < 1000; i++) put(whole.store, `/large/${i}`, 1)
  put(whole.store, "/small/x", 7)
  expect(whole.store.sync()).toBe(0)
  const { store, disk } = mounted(file, FEW)
  const stat = newStat()
  expect(look(store, "/large/5")).toBe(1)
  expect(store.stat("/large", true, stat)).toBe(0)
  expect(stat.type).toBe(FileType.DIR)
  expect(store.rmdir("/large")).toBe(-Errno.NOTEMPTY)
  expect(store.rename("/large", "/small/large")).toBe(0)
  expect(look(store, "/small/x")).toBe(7)
  expect(look(store, "/small/large/5")).toBe(1)
  expect(namesIn(store, "/small/large")).toEqual(Array.from({ length: 1000 }, (_, i) => String(i)))
  expect(store.sync()).toBe(0)
  isSound(store, disk)
  const again = mounted(file, MANY)
  expect(namesIn(again.store, "/small/large").length).toBe(1000)
  isSound(again.store, again.disk)
})

test("the directory above a removed one is there only as long as it is itself", () => {
  const { store } = mounted(new MemoryFile(), FEW)
  const stat = newStat()
  expect(store.mkdir("/up", 0o755)).toBe(0)
  expect(store.mkdir("/up/here", 0o755)).toBe(0)
  expect(store.stat("/up", true, stat)).toBe(0)
  const up = stat.ino
  const here = store.open("/up/here", OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  expect(store.rmdir("/up/here")).toBe(0)
  expect(store.stat("..", true, stat, here)).toBe(0)
  expect(stat.ino).toBe(up)
  expect(store.rmdir("/up")).toBe(0)
  expect(store.sync()).toBe(0)
  // Whatever gets its row now is not above anything.
  for (let i = 0; i < 20; i++) expect(store.mkdir(`/other${i}`, 0o755)).toBe(0)
  expect(store.stat("..", true, stat, here)).toBe(0)
  expect(stat.nlink).toBe(0)
  expect(store.mkdir("../new", 0o755, here)).toBe(-Errno.NOENT)
  expect(store.rename("/other1", "moved", here)).toBe(-Errno.NOENT)
  store.close(here)
  expect(check(store)).toEqual([])
})
