/** Ordinary changes that are written before mapped files get places in the same save, and what a file that ends makes of them. */
import { afterAll, expect, test } from "bun:test"
import { USER } from "../../../kernel/tables/layout.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { afterCut, pagesOf, put, setSomeAside, SIZES, SparseFile } from "../full-device.ts"
import { type Mounted, mounted } from "../mounted.ts"

await chooseForFile(afterAll)

/** Every tab begins with an empty `/tmp`, and frees what was in the old one bit by bit. */
const EMPTIED = { name: "tmp", mode: 0o1777, owner: USER }
const open = (file: SparseFile): Mounted => mounted(file, SIZES, EMPTIED)
const NAMES = 40
const NEW = 10
/** The device has places for more than the first of these, and for fewer than the second. */
const [CERTAIN, LATER] = [100, 700]

test("after a commit in between, changes that were written earlier aren't saved once more", () => {
  const file = new SparseFile()
  const first = open(file).store
  expect(first.mkdir("/tmp", 0o755)).toBe(0)
  for (let i = 0; i < NAMES; i++) expect(put(first, `/tmp/${i}`, 1, 1)).toBe(0)
  expect(first.sync()).toBe(0)

  const { store, disk } = open(file)
  expect(put(store, "/before", 1, 1)).toBe(0)
  expect(store.sync()).toBe(0)
  const { log, space } = disk
  disk.growAhead()
  while (!log.isAheadWritten || !space.isReserveWritten || space.certain < CERTAIN) {
    expect(disk.lacksAside).toBe(true)
    setSomeAside(disk)
  }
  expect(put(store, "/new", 2, NEW)).toBe(0)
  expect(disk.loader.placesForMapped()).toBeGreaterThan(0)
  // The browser ends the file before the save has come any further, and opens it again.
  expect(disk.isStillMine()).toBe(true)
  file.room = 0
  expect(put(store, "/later", 3, LATER)).toBe(0)
  const commits = store.w[Head.COMMITS]!
  expect(store.sync()).toBe(-Errno.NOSPC)
  // What was in `/tmp` has made room, but not enough.
  expect(store.w[Head.COMMITS]).toBeGreaterThan(commits)
  const cut = afterCut(file)
  expect([pagesOf(cut, "/new", 2), pagesOf(cut, "/later", 3)]).toEqual([NEW, -1])
  file.room = Infinity
  expect(store.sync()).toBe(0)
  const saved = afterCut(file)
  expect([pagesOf(saved, "/new", 2), pagesOf(saved, "/later", 3)]).toEqual([NEW, LATER])
})
