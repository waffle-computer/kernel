import { afterAll, expect, test } from "bun:test"
import { OpenFlag, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { expectCommit, expectDiskCore, expectPages } from "./checked.ts"
import { mounted, type Sizes } from "../mounted.ts"

await chooseForFile(afterAll)

/**
 * A tree gives back only the log before its own place. When the log grew by more than a segment while that tree was on its
 * way, another one gives back the rest, and it has to be written before a program is refused.
 */

const SIZES: Sizes = { inodes: 4096, pages: 256 }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const MIB = 24
const FILES = 1500
const name = (round: number, i: number): string => "/" + `${round}-${i}-`.padEnd(200, "x")

/** What would survive a crash now, before any later sync can save the same names. */
function expectSaved(file: MemoryFile, pages: number): void {
  const { store: saved, disk: reopened } = mounted(
    file.crashed(() => false),
    SIZES,
  )
  expectDiskCore(reopened)
  for (let i = 0; i < FILES; i++) {
    expect(saved.open(name(0, i), OpenFlag.READ, 0)).toBe(-StoreErrno.NOENT)
    const fd = saved.open(name(1, i), OpenFlag.READ, 0)
    expect(fd).toBeGreaterThan(0)
    expect(saved.close(fd)).toBe(0)
  }
  expectPages(saved, "/big", Array<number>(pages).fill(1))
}

test.each([
  ["no tree", false],
  ["a tree", true],
])("a page still fits after many files were renamed with %s on its way", (_, isTreeOnItsWay) => {
  const file = new MemoryFile()
  file.limit = MIB * SEGMENT
  const { store, disk } = mounted(file, SIZES)
  expectDiskCore(disk)
  const { space, index } = disk.volume
  /** Blocks for contents, beside four segments, the pages in memory and a new tree with its map. */
  const left = (): number =>
    (space.segments - 4) * SEGMENT_BLOCKS - space.contents - SIZES.pages - index.tree.nodes - 8
  for (let i = 0; i < FILES; i++) {
    const fd = store.open(name(0, i), NEW, 0o644)
    expect(fd).toBeGreaterThan(0)
    expect(store.close(fd)).toBe(0)
  }
  expectCommit(store, disk)
  const big = store.open("/big", NEW, 0o644)
  expect(big).toBeGreaterThan(0)
  let pages = 0
  const add = (count: number): void => {
    const wrote = store.write(big, new Uint8Array(count * PAGE).fill(1), pages * PAGE)
    expect(wrote).toBe(count * PAGE)
    pages += count
    expect(store.size(big)).toBe(pages * PAGE)
  }
  disk.checkpointAt = 0
  for (let i = 0; i < 6; i++) {
    while (disk.step());
    add(1)
    expectCommit(store, disk)
  }
  disk.checkpointAt = Infinity
  while (space.segments < MIB || left() > 250) {
    add(32)
    expectCommit(store, disk)
  }
  if (isTreeOnItsWay) {
    disk.checkpointAt = 0
    disk.step()
    disk.checkpointAt = Infinity
  }
  for (let i = 0; i < FILES; i++) expect(store.rename(name(0, i), name(1, i))).toBe(0)
  expectCommit(store, disk)
  expectSaved(file, pages)
  expect(left()).toBeGreaterThan(200)
  add(1)
  expectCommit(store, disk)
  expect(store.close(big)).toBe(0)

  expectSaved(file, pages)
})
