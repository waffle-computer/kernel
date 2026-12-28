/** What a volume says of names and of the top directory, before any of it is in memory and afterwards. */
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { Item } from "../../../store/disk/items.ts"
import { namesIn } from "../../../store/disk/saved-names.ts"
import { SavedPaths } from "../../../store/disk/saved-paths.ts"
import { newStat, ROOT_INO, type StoreStat } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted, type Sizes } from "../mounted.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)
afterEach(() => void setSystemTime())

const SIZES: Sizes = { inodes: 256, pages: 128 }

function statOf(store: Programs, path: string): StoreStat {
  const stat = newStat()
  expect(store.stat(path, false, stat)).toBe(0)
  return stat
}

test("a path leads through links and upwards as for programs, and one that leads round has an end", () => {
  const file = new MemoryFile()
  const { store } = mounted(file, SIZES)
  for (const path of ["/first", "/first/inner", "/other"]) expect(store.mkdir(path, 0o755)).toBe(0)
  const links = {
    "/first/up": "../other",
    "/first/top": "/other",
    "/first/here": "inner",
    "/first/round": "round",
  }
  for (const [path, target] of Object.entries(links)) expect(store.symlink(target, path)).toBe(0)
  expect(store.sync()).toBe(0)
  const numberOf = (path: string): number => statOf(store, path).ino
  const [first, inner, other] = [numberOf("/first"), numberOf("/first/inner"), numberOf("/other")]

  const { index } = mounted(file, SIZES).disk
  /** The directories in which it looks for a name. */
  const way = (path: string, followsLast = true): number[] => {
    const paths = new SavedPaths(index)
    expect(paths.follow(path, followsLast)).toBe(true)
    return Array.from(paths.directories.keys())
  }
  expect(way("/first/up/name")).toEqual([ROOT_INO, first, other])
  expect(way("/first/top/name")).toEqual([ROOT_INO, first, other])
  expect(way("/first/here/name")).toEqual([ROOT_INO, first, inner])
  expect(way("/first/inner/../../../other/name")).toEqual([ROOT_INO, first, other])
  expect(way("/first/round/name")).toEqual([ROOT_INO, first])
  expect(way("/first/round", false)).toEqual([ROOT_INO, first])
})

test("a link without its text is damage, and no link that leads nowhere", () => {
  const file = new MemoryFile()
  const { store } = mounted(file, SIZES)
  expect(store.mkdir("/folder", 0o755)).toBe(0)
  expect(store.symlink("/folder", "/link")).toBe(0)
  expect(store.sync()).toBe(0)
  const link = statOf(store, "/link").ino

  const { index } = mounted(file, SIZES).disk
  expect(namesIn(index, ROOT_INO)).toHaveLength(2)
  expect(new SavedPaths(index).follow("/link/nothing", true)).toBe(true)
  expect(index.tree.remove(link, Item.TEXT, 0)).toBe(true)
  expect(namesIn(index, ROOT_INO)).toBeUndefined()
  expect(new SavedPaths(index).follow("/link/nothing", true)).toBe(false)
})

test("the top directory comes back with everything that was saved of it", () => {
  const file = new MemoryFile()
  const { store } = mounted(file, SIZES)
  setSystemTime(new Date("2026-05-01T10:00:00Z"))
  expect(store.mkdir("/folder", 0o755)).toBe(0)
  setSystemTime(new Date("2026-05-02T10:00:00Z"))
  expect([store.chown("/", 5, 6), store.chmod("/", 0o1751)]).toEqual([0, 0])
  expect(store.sync()).toBe(0)
  const saved = statOf(store, "/")
  expect(saved).toMatchObject({ uid: 5, gid: 6, mode: 0o1751, nlink: 3 })
  setSystemTime(new Date("2026-05-03T10:00:00Z"))
  expect(statOf(mounted(file, SIZES).store, "/")).toEqual(saved)
})
