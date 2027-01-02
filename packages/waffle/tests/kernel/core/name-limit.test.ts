/** A directory that has room for another name now must also have room after a fresh mount. */
import { afterAll, expect, test } from "bun:test"
import { Making } from "../../../kernel/core/making.ts"
import type { NamesInRust } from "../../../kernel/core/disk/names.ts"
import { Errno, newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { mounted } from "../../store/mounted.ts"
import type { Programs } from "../../store/programs.ts"
import { chooseForFile } from "../scene.ts"
import { checkDisk } from "../audit/disk.ts"
import { check } from "../audit/store.ts"
import { Volume } from "./disk-volume.ts"

await chooseForFile(afterAll)
const CREATE = OpenFlag.CREAT | OpenFlag.EXCL | OpenFlag.WRITE
const SIZES = { inodes: 128, pages: 32 }
// Eight data pages fit twice, each with 512 places of which 11/16 may be used.
const LIMIT = 2816
const path = (i: number): string => `/many/${i}`

function make(store: Programs, name: string): number {
  const fd = store.open(name, CREATE, 0o644)
  return fd < 0 ? fd : store.close(fd)
}

function full() {
  const file = new MemoryFile()
  const { store } = mounted(file, SIZES)
  expect(store.mkdir("/many", 0o755)).toBe(0)
  expect(store.mkdir("/other", 0o755)).toBe(0)
  for (let i = 0; i < LIMIT; i++) expect(make(store, path(i))).toBe(0)
  expect(make(store, path(LIMIT))).toBe(-Errno.NOSPC)
  expect(store.sync()).toBe(0)
  return file
}

test("both copies of a table fit beside the reserved pages", () => {
  const { core } = new Volume()
  // Page zero, three for answers and two index pages leave six data pages
  // in a cache of twelve. Three per copy rounds down to two.
  expect(core.nameTablePages(12)).toBe(2)
  expect(core.nameTablePages(14)).toBe(4)
  expect(core.nameTablePages(1024)).toBe(256)
  expect(core.nameTablePages(4096)).toBe(512)
})

test("a full directory can be opened again and a removed name leaves room for one more", () => {
  const file = full()
  const smaller = mounted(new MemoryFile(file), { ...SIZES, pages: 16 })
  expect(smaller.store.stat(path(0), true, newStat())).toBe(-Errno.NOMEM)
  const { store, disk } = mounted(file, SIZES)
  expect(make(store, path(LIMIT))).toBe(-Errno.NOSPC)
  const stat = newStat()
  for (let i = 0; i < LIMIT; i++) expect(store.stat(path(i), true, stat)).toBe(0)
  expect(store.unlink(path(0))).toBe(0)
  expect(make(store, path(LIMIT))).toBe(0)
  expect(store.sync()).toBe(0)
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
})

test("only changes that add a name to the full directory are refused", () => {
  const { store, disk } = mounted(full(), SIZES)
  const from = "/other/source"
  const free = "/many/new"
  expect(make(store, from)).toBe(0)
  expect(store.link(from, free)).toBe(-Errno.NOSPC)
  expect(store.mkdir(free, 0o755)).toBe(-Errno.NOSPC)
  expect(store.symlink(from, free)).toBe(-Errno.NOSPC)
  expect(store.rename(from, free)).toBe(-Errno.NOSPC)
  expect(store.stat(free, true, newStat())).toBe(-Errno.NOENT)
  expect(store.rename(path(0), free)).toBe(0)
  expect(store.rename(from, path(1))).toBe(0)
  expect(store.rename(free, from)).toBe(0)
  expect(store.link(from, free)).toBe(0)
  expect(store.rename(free, path(1))).toBe(0)
  expect(store.rename(from, free)).toBe(0)
  expect(store.sync()).toBe(0)
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
})

test("startup can use just one more sixteenth of the table", () => {
  const { store } = mounted(full(), { ...SIZES, inodes: 512 })
  const start = (i: number) => store.make({ kind: Making.LINK, path: path(i), target: "x" })
  const reserve = (8 * 512) / 16
  for (let i = 0; i < reserve; i++) expect(start(LIMIT + i)).toBe(0)
  expect(start(LIMIT + reserve)).toBe(-Errno.NOSPC)
  expect(store.sync()).toBe(0)
})

test("a memory mount can have more names than a saved directory", () => {
  const { store } = mounted(new MemoryFile(), { ...SIZES, inodes: 4096 })
  expect(store.mkdir("/many", 0o755)).toBe(0)
  expect(store.make({ kind: Making.MOUNT, path: "/many", mode: 0o755, pages: SIZES.pages })).toBe(0)
  expect(make(store, path(0))).toBe(0)
  for (let i = 1; i <= LIMIT; i++) expect(store.link(path(0), path(i))).toBe(0)
  expect(check(store)).toEqual([])
})

test("a thousand replacements at the limit need only a few rebuilds", () => {
  const { store, disk } = mounted(full(), SIZES)
  expect(store.stat(path(0), true, newStat())).toBe(0)
  const { room } = disk.names as NamesInRust
  const table = room.table.bind(room)
  let rebuilds = 0
  room.table = (...args) => {
    rebuilds++
    return table(...args)
  }
  for (let i = 0; i < 1000; i++) {
    expect(store.unlink(path(i))).toBe(0)
    expect(make(store, path(LIMIT + i))).toBe(0)
  }
  expect(store.sync()).toBe(0)
  expect(rebuilds).toBeLessThanOrEqual(4)
  expect(check(store)).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
})
