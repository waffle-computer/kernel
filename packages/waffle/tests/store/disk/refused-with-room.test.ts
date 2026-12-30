import { expect, test } from "bun:test"
import { OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import { PAGE, type Sizes } from "../../../kernel/tables/store.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../in-typescript.ts"

/**
 * A tree gives back only the log before its own place. When the log grew by more than a segment while that tree was on its
 * way, another one gives back the rest, and it has to be written before a program is refused.
 */

const SIZES: Sizes = { inodes: 4096, dentries: 8192, handles: 32, pages: 256 }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const MIB = 24
const FILES = 1500
const name = (round: number, i: number): string => `${round}-${i}-`.padEnd(200, "x")

test.each([
  ["no tree", false],
  ["a tree", true],
])("a page still fits after many files were renamed with %s on its way", (_, isTreeOnItsWay) => {
  const file = new MemoryFile()
  file.limit = MIB * SEGMENT
  const { store, disk } = mounted(file, SIZES)
  const { space, index } = disk.volume
  /** Blocks for contents, beside four segments, the pages in memory and a new tree with its map. */
  const left = (): number =>
    (space.segments - 4) * SEGMENT_BLOCKS - space.contents - SIZES.pages - index.tree.nodes - 8
  const save = (): void => expect(store.sync()).toBe(0)
  for (let i = 0; i < FILES; i++) store.close(store.open(ROOT_INO, name(0, i), NEW, 0o644))
  save()
  const big = store.open(ROOT_INO, "/big", NEW, 0o644)
  let pages = 0
  const add = (count: number): void => {
    const wrote = store.write(big, new Uint8Array(count * PAGE).fill(1), pages * PAGE)
    expect(wrote).toBe(count * PAGE)
    pages += count
  }
  disk.checkpointAt = 0
  for (let i = 0; i < 6; i++) {
    while (disk.step());
    add(1)
    save()
  }
  disk.checkpointAt = Infinity
  while (space.segments < MIB || left() > 250) {
    add(32)
    save()
  }
  if (isTreeOnItsWay) {
    disk.checkpointAt = 0
    disk.step()
    disk.checkpointAt = Infinity
  }
  for (let i = 0; i < FILES; i++)
    expect(store.rename(ROOT_INO, name(0, i), ROOT_INO, name(1, i))).toBe(0)
  save()
  expect(left()).toBeGreaterThan(200)
  add(1)
  save()
})
