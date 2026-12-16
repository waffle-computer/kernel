import { bytesEqual } from "../bytes.js"
import { OPEN_INTENT_BYTES, OPEN_INTENT_OFFSET } from "./format.js"
import { DISKFS_OPFS_META, DISKFS_OPFS_ROOT } from "./opfs-layout.js"
import { domErrorName, requireOpfsRoot } from "./storage-availability.js"

/** The DOM errors a path walk raises when an entry on the path is gone or is no longer a file. */
const MISSING_ENTRY: ReadonlySet<string | undefined> = new Set([
  "NotFoundError",
  "TypeMismatchError",
])

/** The `meta` file an OPFS volume holds open, through both of its handles. */
export interface HeldMeta {
  readonly dirName: string
  readonly file: FileSystemFileHandle
  readonly handle: {
    getSize(): number
    read(buffer: ArrayBufferView, options?: { at?: number }): number
  }
}

/**
 * Whether the volume's `meta` path, resolved again from the storage root, is no longer the file
 * the volume holds open: an entry on the path is gone, `isSameEntry` says another entry, or the
 * file there differs from the open one in size or open-intent token. Chromium, Firefox and WebKit
 * compare entries by path, so a `meta` created again at the same path only shows in its bytes.
 * Every other failure of the walk is rethrown.
 */
export async function metaMoved(held: HeldMeta): Promise<boolean> {
  let found: FileSystemFileHandle
  try {
    const root = await requireOpfsRoot("OPFS storage is unavailable")
    const disks = await root.getDirectoryHandle(DISKFS_OPFS_ROOT)
    const dir = await disks.getDirectoryHandle(held.dirName)
    found = await dir.getFileHandle(DISKFS_OPFS_META)
  } catch (error) {
    if (MISSING_ENTRY.has(domErrorName(error))) return true
    throw error
  }
  if (!(await found.isSameEntry(held.file))) return true
  return !(await sameBytes(held, await found.getFile()))
}

/** The file at the path has the open file's size and the same open-intent token, or none. */
async function sameBytes(held: HeldMeta, file: Blob): Promise<boolean> {
  const size = held.handle.getSize()
  if (file.size !== size) return false
  const end = Math.min(size, OPEN_INTENT_OFFSET + OPEN_INTENT_BYTES)
  if (end <= OPEN_INTENT_OFFSET) return true
  const ours = new Uint8Array(end - OPEN_INTENT_OFFSET)
  const read = held.handle.read(ours, { at: OPEN_INTENT_OFFSET })
  if (read !== ours.byteLength) return false
  const theirs = new Uint8Array(await file.slice(OPEN_INTENT_OFFSET, end).arrayBuffer())
  return bytesEqual(ours, theirs)
}
