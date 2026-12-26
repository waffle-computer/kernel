/** A device that is full itself. It says so only when something is written where the file has nothing yet, not when the file gets longer. */
import { expect } from "bun:test"
import {
  OpenFlag,
  PAGE,
  ROOT_INO,
  type SharedStore,
  StoreErrno as Errno,
  type StoreSizes as Sizes,
} from "../kernel/core.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import { SEGMENT_BLOCKS } from "../../store/disk/space.ts"
import { LoopFile } from "./disk-day.ts"
import type { MemoryFile } from "./memory-file.ts"
import { type Mounted, mounted } from "./mounted.ts"

export const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 1024 }

export class SparseFile extends LoopFile {
  /** So many more blocks the device has. */
  room = Infinity
  /** The device needs room also for a shorter file, as one that writes each change to a new place. */
  staysLong = false
  /** The first block of each write that found no room. */
  readonly refused: number[] = []
  private readonly there = new Set<number>()
  /** Blocks that have a place on the device. */
  get placed(): number {
    return this.there.size
  }
  override write(from: Uint8Array, options: { at: number }): number {
    const blocks: number[] = []
    for (let i = Math.floor(options.at / PAGE); i * PAGE < options.at + from.length; i++)
      if (!this.there.has(i)) blocks.push(i)
    if (blocks.length > this.room) {
      this.refused.push(Math.floor(options.at / PAGE))
      throw new DOMException("no space left", "QuotaExceededError")
    }
    this.room -= blocks.length
    for (const block of blocks) this.there.add(block)
    return super.write(from, options)
  }
  override truncate(size: number): void {
    if (this.staysLong && size < this.getSize())
      throw new DOMException("no space left", "QuotaExceededError")
    super.truncate(size)
    for (const block of this.there)
      if (block * PAGE >= size && this.there.delete(block)) this.room++
  }
  /** Blocks that the volume takes for written, although they have no place. */
  wronglyWritten({ space }: SharedDisk): number {
    let count = 0
    for (let block = 0; block < space.segments * SEGMENT_BLOCKS; block++)
      if (space.written.has(block) && !this.there.has(block)) count++
    return count
  }
}

export function put(store: SharedStore, path: string, value: number, pages: number): number {
  const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.TRUNC | OpenFlag.WRITE, 0o644)
  if (h < 0) return h
  const page = new Uint8Array(PAGE).fill(value)
  let result = 0
  for (let i = 0; i < pages && result >= 0; i++) result = store.write(h, page, i * PAGE)
  store.close(h)
  return Math.min(result, 0)
}
/** How many pages of this value the file has, or -1 without it. */
export function pagesOf(store: SharedStore, path: string, value: number): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return -1
  const page = new Uint8Array(PAGE)
  let count = 0
  while (store.read(h, page, count * PAGE) === PAGE && page.every((byte) => byte === value)) count++
  store.close(h)
  return count
}

/** Pages in a file of half a MiB. */
export const PIECE = 128
export const OLD = 16
/** What the disk Worker does in one moment in which nobody waits. */
export function setSomeAside(disk: SharedDisk): void {
  if (disk.needsRoomAside) disk.growForAside()
  else disk.setAside()
}
/** What it does while nobody waits. */
export function setAside(disk: SharedDisk): void {
  while (disk.lacksAside) setSomeAside(disk)
}
/** 8 MiB in files of half a MiB, all saved. */
export function fillOld({ store, disk }: Mounted): void {
  for (let i = 0; i < OLD; i++) {
    expect(put(store, `/old${i}`, 1 + i, PIECE)).toBe(0)
    expect(store.sync()).toBe(0)
  }
  while (disk.step());
}
export const nextTab = (file: MemoryFile): Mounted => mounted(file, SIZES)
/** The same in a new volume, and some time after that. */
export function filled(file: MemoryFile): Mounted {
  const mount = nextTab(file)
  fillOld(mount)
  setAside(mount.disk)
  return mount
}
export const afterCut = (file: MemoryFile): SharedStore => nextTab(file.crashed(() => false)).store

const numbers = (count: number): number[] => Array.from({ length: count }, (_, i) => i)
export function deleteOld(store: SharedStore, count: number): void {
  for (let i = 0; i < count; i++) expect(store.unlink(ROOT_INO, `/old${i}`)).toBe(0)
}
export const oldIn = (store: SharedStore): number[] =>
  numbers(OLD).map((i) => pagesOf(store, `/old${i}`, 1 + i))
export const without = (count: number): number[] =>
  numbers(OLD).map((i) => (i < count ? -1 : PIECE))

/** Files of half a MiB until one does not fit any more, which is the last one. */
export function fillUp(store: SharedStore): number {
  let errno = 0
  let count = 0
  for (; errno === 0 && count < 200; count++)
    errno = put(store, `/new${count}`, 50, PIECE) || store.sync()
  expect(errno).toBe(-Errno.NOSPC)
  return count - 1
}
