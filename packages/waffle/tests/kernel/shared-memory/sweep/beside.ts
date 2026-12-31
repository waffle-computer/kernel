/** Mapped files beside ordinary ones in the disk Worker's real loop, and what the next mount finds of both. */
import { expect } from "bun:test"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { DISK_OWNER } from "../../../../kernel/tables/layout.ts"
import { OpenFlag, ROOT_INO } from "../../../../kernel/tables/files.ts"
import { layoutOf } from "../../../../kernel/tables/store.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { checkDisk } from "../../audit/disk.ts"
import { check } from "../../audit/store.ts"
import { SharedStore } from "../../core.ts"
import { unlink } from "../../core/programs.ts"
import { PIECE, STORE_PAGE } from "./fixture.ts"
import type { Loop } from "./loop.ts"

const FIRST_VALUE = 100
export const CHANGE = "/open/change"
export const REMOVE = "/open/remove"
export const KEEP = "/open/keep"
/** Each of the ordinary files has so many pages. */
export const PLAIN = 10
export const [BEFORE, AFTER] = [8, 18]

export interface MappedOne {
  readonly part: number
  readonly path: string
  readonly value: number
  readonly size: number
  /** From one page that is on the disk to the next. */
  readonly step: number
}
interface Many {
  readonly count: number
  readonly size: number
  readonly step?: number
  /** `false`: their buffers have what the disk has. */
  readonly isChanged?: boolean
}
/** Mapped files with changes that only their buffers have. */
export async function mapMany(
  loop: Loop,
  { count, size, step = STORE_PAGE, isChanged = true }: Many,
): Promise<MappedOne[]> {
  const all: MappedOne[] = []
  for (let i = 0; i < count; i++) {
    const one = { path: `/open/mapped${i}`, value: FIRST_VALUE + i, size, step }
    const isWhole = step === STORE_PAGE
    const { mapping } = await (isWhole
      ? loop.mappedAsWritten(size, one.path)
      : loop.mapped(size, one.path, step))
    if (isChanged) loop.stored.writeAll(mapping, one.value)
    all.push({ ...one, part: mapping.part })
  }
  return all
}

/** What the next mount of that volume finds. */
export function reopened(file: MemoryFile) {
  const at = layoutOf({ inodes: 4096, dentries: 8192, handles: 32, pages: 1024 })
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK_OWNER + 1, file)
  const store = new SharedStore(memory, at, 1)
  store.loader = disk.loader
  store.actFor(0, 0)
  /** `undefined` without the file. */
  const bytes = (path: string, size: number): Uint8Array | undefined => {
    const handle = store.open(ROOT_INO, path, OpenFlag.READ, 0)
    if (handle < 0) return undefined
    const all = new Uint8Array(size)
    for (let from = 0; from < size; from += STORE_PAGE) {
      const page = all.subarray(from, from + STORE_PAGE)
      if (store.read(handle, page, from) < 0) disk.serveLoads()
      expect(store.read(handle, page, from)).toBe(page.length)
    }
    store.close(handle)
    return all
  }
  return {
    bytes,
    /** Ordinary files with the same value in all of their bytes. */
    plain: (path: string, pages = PLAIN): number | undefined => {
      const all = bytes(path, pages * STORE_PAGE)
      return all?.every((byte) => byte === all[0]) ? all[0] : undefined
    },
    blocks: blocksOf(disk),
    /** Of the latest change that the volume has, as `lastChange` counts it. */
    latest: disk.volume.latest,
    problems: (): string[] => check(store).concat(checkDisk(store, disk)),
  }
}
/** So many blocks have contents of files. */
export function blocksOf({ index }: SharedDisk): number {
  let count = 0
  index.eachBlock(() => count++)
  return count
}
export type Found = ReturnType<typeof reopened>
/** As the power goes now. */
export const reopenedNow = (loop: Loop): Found =>
  reopened(loop.stored.volume.file.crashed(() => false))

/** Every byte of a mapped file whose pieces begin with these values. */
function bytesWith(values: readonly number[], step: number): Uint8Array {
  const all = new Uint8Array(values.length * PIECE)
  for (let at = 0; at < all.length; at += step) all.fill(1, at, at + STORE_PAGE)
  for (const [i, value] of values.entries()) all[i * PIECE] = value
  return all
}
/** Whether all of a mapped file is there. Each piece that isn't there has to be whole as it was. */
export function isThere({ bytes }: Found, { path, value, size, step }: MappedOne): boolean {
  const all = bytes(path, size)!
  const values = Array.from({ length: size / PIECE }, (_, i) => all[i * PIECE]!)
  expect(Buffer.compare(all, bytesWith(values, step))).toBe(0)
  for (const one of values) expect([1, value]).toContain(one)
  return values.every((one) => one === value)
}

export function writePlainFiles(loop: Loop): void {
  for (const path of [KEEP, CHANGE, REMOVE]) loop.savePages(path, BEFORE, PLAIN)
}
/** Not saved yet. */
export function changePlainFiles(loop: Loop): void {
  loop.writePages(CHANGE, AFTER, PLAIN)
  expect(unlink(loop.stored.volume.h, REMOVE)).toBe(0)
}
export const plainFiles = ({ plain }: Found) => ({
  keep: plain(KEEP),
  change: plain(CHANGE),
  remove: plain(REMOVE),
})
export const ALL_PLAIN = { keep: BEFORE, change: AFTER, remove: undefined }
