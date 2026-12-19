import { Errno, VfsErrnoError } from "../errno.js"
import { readBoundedBytes, validateReadFileMaxBytes } from "../rooted.js"
import {
  BLOCK_SIZE,
  ROOT_CALLER,
  type FilesystemDriver,
  type InodeId,
  type EntryVersion,
} from "../types.js"
import type { RevisionReader } from "./types.js"

export async function openExternalRevisionReader(
  driver: FilesystemDriver,
  targetIno: InodeId,
): Promise<RevisionReader> {
  // Retain an independent open pin for this reader so TreeStage abort/release cannot reclaim targetIno early.
  driver.retainOpen(targetIno)
  let rev: Awaited<ReturnType<FilesystemDriver["captureRevision"]>>
  let live: Awaited<ReturnType<FilesystemDriver["getattr"]>>
  try {
    live = await driver.getattr(ROOT_CALLER, targetIno)
    rev = await driver.captureRevision(ROOT_CALLER, targetIno)
  } catch (err) {
    driver.releaseOpen(targetIno)
    throw err
  }
  let closed = false
  return {
    version: {
      file: live.fileIdentity,
      content: rev.contentVersion,
      metadata: rev.metadataVersion,
    },
    size: rev.size,
    async read(into: Uint8Array, offset: bigint): Promise<number> {
      if (closed) throw new VfsErrnoError(Errno.EBADF, "RevisionReader is closed")
      if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative read offset")
      if (offset >= rev.size || into.byteLength === 0) return 0
      const rem = rev.size - offset
      const avail = Number(rem < BigInt(into.byteLength) ? rem : BigInt(into.byteLength))
      const blockBig = BigInt(BLOCK_SIZE)
      const startPage = offset / blockBig
      const pageOff = Number(offset % blockBig)
      const pageCount = Math.ceil((pageOff + avail) / BLOCK_SIZE)
      const pages = await driver.readPages(rev, startPage, pageCount)
      let written = 0
      for (let i = 0; i < pages.length && written < avail; i++) {
        const page = pages[i]!
        const sliceStart = i === 0 ? pageOff : 0
        const take = Math.min(avail - written, page.byteLength - sliceStart)
        into.set(page.subarray(sliceStart, sliceStart + take), written)
        written += take
      }
      return written
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      driver.releaseRevision(rev)
      driver.releaseOpen(targetIno)
    },
  }
}

export async function readExternalLinkedFile(
  driver: FilesystemDriver,
  targetIno: InodeId,
  entryVersion: string,
  requestedMaxBytes?: number,
): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
  const maxBytes = validateReadFileMaxBytes(requestedMaxBytes)
  const reader = await openExternalRevisionReader(driver, targetIno)
  try {
    const bytes = await readBoundedBytes(
      reader.size,
      maxBytes,
      (buf) => reader.read(buf, 0n),
      "Linked file exceeds maxBytes",
    )
    return {
      bytes,
      version: {
        file: reader.version.file,
        entry: entryVersion,
        content: reader.version.content,
        metadata: reader.version.metadata,
      },
    }
  } finally {
    await reader.close()
  }
}
