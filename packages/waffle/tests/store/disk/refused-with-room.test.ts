import { afterAll, expect, test } from "bun:test"
import { OpenFlag, PAGE, StoreErrno } from "../../kernel/core.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { chooseForFile } from "../../kernel/scene.ts"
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
  for (let i = 0; i < FILES; i++) {
    const fd = store.open(name(0, i), NEW, 0o644)
    expect(fd).toBeGreaterThan(0)
    expect(store.close(fd)).toBe(0)
  }
  save()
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
    expect(store.rename(name(0, i), name(1, i))).toBe(0)
  save()
  expect(left()).toBeGreaterThan(200)
  add(1)
  save()
  expect(store.close(big)).toBe(0)

  const { store: saved } = mounted(file.crashed(() => false), SIZES)
  for (const i of [0, FILES - 1]) {
    expect(saved.open(name(0, i), OpenFlag.READ, 0)).toBe(-StoreErrno.NOENT)
    const fd = saved.open(name(1, i), OpenFlag.READ, 0)
    expect(fd).toBeGreaterThan(0)
    expect(saved.close(fd)).toBe(0)
  }
  const fd = saved.open("/big", OpenFlag.READ, 0)
  expect(fd).toBeGreaterThan(0)
  expect(saved.size(fd)).toBe(pages * PAGE)
  const last = new Uint8Array(PAGE)
  expect(saved.read(fd, last, (pages - 1) * PAGE)).toBe(PAGE)
  expect(last.every((byte) => byte === 1)).toBe(true)
  expect(saved.close(fd)).toBe(0)
})
