/** Program calls whose outcomes are part of a disk test's setup. */
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { expect } from "bun:test"
import { newStat, OpenFlag, PAGE, StoreErrno as Errno } from "../../kernel/core.ts"
import { VolumeError, type Trouble } from "../../../store/disk/damage.ts"
import { put } from "../one-value.ts"
import type { Programs } from "../programs.ts"

export function expectSync(store: Programs, answer = 0): void {
  expect(store.sync()).toBe(answer)
}

export function expectRemoved(store: Programs, path: string, answer = 0): void {
  expect(store.unlink(path)).toBe(answer)
  expect(store.stat(path, false, newStat())).toBe(-Errno.NOENT)
}

/** A workload can pick a name it has already removed. Only that case allows ENOENT. */
export function removeIfPresent(store: Programs, path: string): void {
  const before = store.stat(path, false, newStat())
  expect([0, -Errno.NOENT]).toContain(before)
  expectRemoved(store, path, before)
}

/** A successful transfer of whole pages can be short when the disk fills. */
export function writeSome(store: Programs, handle: number, bytes: Uint8Array, at = 0): number {
  const count = store.write(handle, bytes, at)
  if (count === -Errno.NOSPC) return count
  expect(count).toBeGreaterThan(0)
  expect(count).toBeLessThanOrEqual(bytes.length)
  expect(count % PAGE).toBe(0)
  return count
}

/** Read every byte of the requested pages, including any old tail after a short overwrite. */
export function expectPages(store: Programs, path: string, values: readonly number[]): void {
  const handle = store.open(path, OpenFlag.READ, 0)
  expect(handle).toBeGreaterThan(0)
  expect(store.size(handle)).toBe(values.length * PAGE)
  const page = new Uint8Array(PAGE)
  for (const [index, value] of values.entries()) {
    expect(store.read(handle, page, index * PAGE)).toBe(PAGE)
    expect(page.every((byte) => byte === value)).toBe(true)
  }
  expect(store.close(handle)).toBe(0)
}

/** A new file or a replacement of the same size. */
export function putPages(store: Programs, path: string, value: number, pages = 1): void {
  expect(put(store, path, value, pages)).toBe(pages * PAGE)
  expectPages(store, path, Array.from({ length: pages }, () => value))
}

/** A prefix can be too short even to identify the format. An unrelated exception is never damage. */
export function expectTrouble(mount: () => unknown, ...allowed: Trouble[]): void {
  try {
    mount()
  } catch (error) {
    if (!(error instanceof VolumeError)) throw error
    expect(allowed).toContain(error.trouble)
    return
  }
  throw new Error("the volume opened")
}

/** Recovery may leave the name missing. If present the file must be one complete, uniform page. */
export function pageValue(store: Programs, path: string): number {
  const handle = store.open(path, OpenFlag.READ, 0)
  if (handle === -Errno.NOENT) return handle
  expect(handle).toBeGreaterThan(0)
  expect(store.size(handle)).toBe(PAGE)
  const page = new Uint8Array(PAGE)
  expect(store.read(handle, page, 0)).toBe(PAGE)
  expect(store.close(handle)).toBe(0)
  expect(page.every((byte) => byte === page[0])).toBe(true)
  return page[0]!
}

/** A previous torn write can block new names. A retry may also make room during open. */
export function createFile(store: Programs, disk: SharedDisk, path: string): number | undefined {
  const wasFull = disk.isRefusing
  const handle = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ, 0o644)
  if (handle === -Errno.NOSPC) {
    expect(wasFull).toBe(true)
    expect(disk.isRefusing).toBe(true)
    return undefined
  }
  expect(handle).toBeGreaterThan(0)
  expect(store.stat(path, false, newStat())).toBe(0)
  return handle
}

export function createPage(store: Programs, disk: SharedDisk, path: string, value: number): boolean {
  const handle = createFile(store, disk, path)
  if (handle === undefined) return false
  expect(store.write(handle, new Uint8Array(PAGE).fill(value), 0)).toBe(PAGE)
  expect(store.close(handle)).toBe(0)
  expectPages(store, path, [value])
  return true
}
