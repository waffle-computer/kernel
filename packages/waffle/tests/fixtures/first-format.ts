import { DISKFS_OPFS_META } from "../../vfs/diskfs/opfs-layout.js"
import type { FakeOpfsDirectory } from "../../../../tools/waffle-sim/origin/opfs.ts"
import type { FakeSyncAccessHandle } from "../../../../tools/waffle-sim/origin/opfs-handles.ts"

/** The writes to `meta` of a first format, in order: each is flushed before the next one. */
export const FormatWrite = { MARKER: 0, SUPERBLOCK: 1, TOKEN: 2 } as const
export const FORMAT_WRITES = 3

export interface MetaWrite {
  readonly at: number
  readonly bytes: Uint8Array
}

/** How much of the write number `index` to `meta` the browser keeps; all of it if undefined. */
type Keep = (index: number) => number | undefined

/** Record the writes of `handle`, and shorten those that `keep` picks. */
function watchWrites(
  handle: FakeSyncAccessHandle,
  writes: MetaWrite[],
  keep: Keep,
): FakeSyncAccessHandle {
  const write = handle.write.bind(handle)
  handle.write = (bytes, at) => {
    const kept = keep(writes.length) ?? bytes.byteLength
    writes.push({ at: at?.at ?? 0, bytes: bytes.slice() })
    return write(bytes.subarray(0, kept), at)
  }
  return handle
}

/** Watch the writes to `meta`, and shorten those that `keep` picks. */
export function watchMeta(volume: FakeOpfsDirectory, keep: Keep = () => undefined): MetaWrite[] {
  const writes: MetaWrite[] = []
  const find = volume.getFileHandle.bind(volume)
  volume.getFileHandle = async (name, options) => {
    const file = await find(name, options)
    if (name !== DISKFS_OPFS_META) return file
    const open = file.createSyncAccessHandle.bind(file)
    file.createSyncAccessHandle = async () => watchWrites(await open(), writes, keep)
    return file
  }
  return writes
}

/** `meta` after the first `count` of `writes`, and `kept` bytes of the one after them. */
export function metaAfter(writes: readonly MetaWrite[], count: number, kept: number): Uint8Array {
  const landed = writes.slice(0, count)
  if (kept > 0) landed.push({ at: writes[count]!.at, bytes: writes[count]!.bytes.slice(0, kept) })
  const ends = landed.map(({ at, bytes }) => at + bytes.byteLength)
  const meta = new Uint8Array(Math.max(0, ...ends))
  for (const { at, bytes } of landed) meta.set(bytes, at)
  return meta
}
