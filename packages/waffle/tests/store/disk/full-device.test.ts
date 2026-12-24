import { expect, test } from "bun:test"
import {
  check,
  checkDisk,
  OpenFlag,
  PAGE,
  ROOT_INO,
  StoreErrno as Errno,
  type SharedStore,
  type StoreSizes as Sizes,
} from "../../kernel/core.ts"
import { SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"

/** A device that is full itself. It says so only when something is written where the file has nothing yet, not when the file gets longer. */

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
const HANG_MS = 60_000

class SparseFile extends MemoryFile {
  /** So many more blocks the device has. */
  room = Infinity
  private readonly there = new Set<number>()
  override write(from: Uint8Array, options: { at: number }): number {
    const blocks: number[] = []
    for (let i = Math.floor(options.at / PAGE); i * PAGE < options.at + from.length; i++)
      if (!this.there.has(i)) blocks.push(i)
    if (blocks.length > this.room) throw new DOMException("no space left", "QuotaExceededError")
    this.room -= blocks.length
    for (const block of blocks) this.there.add(block)
    return super.write(from, options)
  }
  override truncate(size: number): void {
    super.truncate(size)
    for (const block of this.there)
      if (block * PAGE >= size && this.there.delete(block)) this.room++
  }
}

function put(store: SharedStore, path: string, value: number, pages: number): number {
  const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.TRUNC | OpenFlag.WRITE, 0o644)
  if (h < 0) return h
  const page = new Uint8Array(PAGE).fill(value)
  let result = 0
  for (let i = 0; i < pages && result >= 0; i++) result = store.write(h, page, i * PAGE)
  store.close(h)
  return Math.min(result, 0)
}
/** How many pages of this value the file has, or -1 without it. */
function pagesOf(store: SharedStore, path: string, value: number): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ)
  if (h < 0) return -1
  const page = new Uint8Array(PAGE)
  let count = 0
  while (store.read(h, page, count * PAGE) === PAGE && page.every((byte) => byte === value)) count++
  store.close(h)
  return count
}
const PIECE = 128
/** 8 MiB in files of half a MiB, all saved. */
function filled(file: SparseFile): Mounted {
  const mount = mounted(file, SIZES)
  for (let i = 0; i < 16; i++) {
    expect(put(mount.store, `/old${i}`, 1 + i, PIECE)).toBe(0)
    expect(mount.store.sync()).toBe(0)
  }
  while (mount.disk.step());
  return mount
}
const afterCut = (file: MemoryFile): SharedStore =>
  mounted(
    file.crashed(() => false),
    SIZES,
  ).store

test(
  "a file can be deleted on a device that is full",
  () => {
    const file = new SparseFile()
    const { store, disk } = filled(file)
    file.room = 0
    for (let i = 0; i < 8; i++) {
      expect(store.unlink(ROOT_INO, `/old${i}`)).toBe(0)
      expect(store.sync()).toBe(0)
    }
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    const after = afterCut(file)
    expect(Array.from({ length: 16 }, (_, i) => pagesOf(after, `/old${i}`, 1 + i))).toEqual(
      Array.from({ length: 16 }, (_, i) => (i < 8 ? -1 : PIECE)),
    )
  },
  HANG_MS,
)

test(
  "what was deleted makes room for something new",
  () => {
    const file = new SparseFile()
    const { store, disk } = filled(file)
    file.room = 0
    for (let i = 0; i < 8; i++) expect(store.unlink(ROOT_INO, `/old${i}`)).toBe(0)
    expect(store.sync()).toBe(0)
    for (let i = 0; i < 4; i++) {
      expect(put(store, `/new${i}`, 50 + i, PIECE)).toBe(0)
      expect(store.sync()).toBe(0)
    }
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
    const after = afterCut(file)
    for (let i = 0; i < 4; i++) expect(pagesOf(after, `/new${i}`, 50 + i)).toBe(PIECE)
  },
  HANG_MS,
)

test(
  "deleting makes room while something waits that does not fit",
  () => {
    const file = new SparseFile()
    const { store } = filled(file)
    file.room = 0
    let errno = 0
    let count = 0
    for (; errno === 0 && count < 200; count++)
      errno = put(store, `/new${count}`, 50, PIECE) || store.sync()
    expect(errno).toBe(-Errno.NOSPC)
    console.log("files that fit", count - 1, "of pages", PIECE, SEGMENT_BLOCKS)
    for (let i = 0; i < 8; i++) expect(store.unlink(ROOT_INO, `/old${i}`)).toBe(0)
    expect(store.sync()).toBe(0)
  },
  HANG_MS,
)
