/** Program calls whose outcomes are part of a disk test's setup. */
import { NamesInRust } from "../../../kernel/core/disk/names.ts"
import { isInRust } from "../../kernel/core/files.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { expect } from "bun:test"
import { newStat, OpenFlag, Errno } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { VolumeError, type Trouble } from "../../../store/disk/damage.ts"
import type { Programs } from "../programs.ts"

const CREATE = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ

/** A read can succeed on either core, even if the mount silently picked the wrong one. */
export function expectDiskCore(disk: SharedDisk): void {
  expect(disk.names instanceof NamesInRust).toBe(isInRust())
}

export function expectSync(store: Programs, answer = 0): void {
  expect(store.sync()).toBe(answer)
}

/** A sync after a write or rename must put the changes in the log before returning. */
export function expectCommit(store: Programs, disk: SharedDisk): void {
  const before = disk.commits
  expectSync(store)
  expect(disk.commits).toBeGreaterThan(before)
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
    page.fill(~value)
    expect(store.read(handle, page, index * PAGE)).toBe(PAGE)
    expect(page.every((byte) => byte === value)).toBe(true)
  }
  expect(store.close(handle)).toBe(0)
}

function fill(store: Programs, handle: number, path: string, value: number, pages: number): void {
  const bytes = new Uint8Array(pages * PAGE).fill(value)
  expect(store.write(handle, bytes, 0)).toBe(bytes.length)
  expect(store.close(handle)).toBe(0)
  expectPages(
    store,
    path,
    Array.from({ length: pages }, () => value),
  )
}

/** A new file or a replacement of the same size. */
export function putPages(store: Programs, path: string, value: number, pages = 1): void {
  const handle = store.open(path, CREATE, 0o644)
  expect(handle).toBeGreaterThan(0)
  fill(store, handle, path, value, pages)
}

/** A prefix can be too short even to identify the format. An unrelated exception is never damage. */
export function expectTrouble(mount: () => unknown, wanted: Trouble): void {
  try {
    mount()
  } catch (error) {
    if (!(error instanceof VolumeError)) throw error
    expect(error.trouble).toBe(wanted)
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
  const handle = store.open(path, CREATE, 0o644)
  if (handle === -Errno.NOSPC) {
    expect(wasFull).toBe(true)
    expect(disk.isRefusing).toBe(true)
    return undefined
  }
  expect(handle).toBeGreaterThan(0)
  expect(store.stat(path, false, newStat())).toBe(0)
  return handle
}

export function createPage(
  store: Programs,
  disk: SharedDisk,
  path: string,
  value: number,
): boolean {
  const handle = createFile(store, disk, path)
  if (handle === undefined) return false
  fill(store, handle, path, value, 1)
  return true
}
