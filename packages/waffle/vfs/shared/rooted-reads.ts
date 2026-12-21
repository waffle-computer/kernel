import { NodeKinds } from "../../core/node-kinds.js"
import { copyBytesFrom } from "../bytes.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import { readFromRevision, toPathStat } from "../ofd.js"
import { ACCESS_READ, checkInodeAccess } from "../permissions.js"
import type { RootedMountView, RootedResolvedTarget } from "../rooted.js"
import {
  DEFAULT_READ_FILE_MAX_BYTES,
  MAX_READ_FILE_MAX_BYTES,
  type CallerContext,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryEntry,
  type EntryVersion,
  type InodeId,
  type MountId,
} from "../types.js"
import { useWalkedInode } from "../walk-retry.js"
import { requireContent } from "./pending.js"

/** Streaming reader handle for fused whole-file reads without whole-file owner buffers. */
export interface FusedReadStream {
  readonly size: bigint
  readonly version: EntryVersion
  readChunk(into: Uint8Array, offset: bigint): Promise<number>
  close(): Promise<void>
}

interface MountRefHost {
  retainMountRef(mountId: MountId): void
  releaseMountRef(mountId: MountId): Promise<void>
}

export function validateReadFileMaxBytes(requested: number | undefined): number {
  const maxBytes = requested ?? DEFAULT_READ_FILE_MAX_BYTES
  if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_READ_FILE_MAX_BYTES) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid maxBytes (${maxBytes})`)
  }
  return maxBytes
}

export async function readBoundedBytes(
  size: bigint,
  maxBytes: number,
  read: (buf: Uint8Array) => Promise<number>,
  exceededMessage?: string,
): Promise<Uint8Array> {
  if (size > BigInt(maxBytes)) {
    throw new VfsErrnoError(Errno.ERANGE, exceededMessage ?? `File exceeds maxBytes (${maxBytes})`)
  }
  const buf = new Uint8Array(Number(size))
  const n = await read(buf)
  return n === buf.byteLength ? buf : buf.subarray(0, n)
}

async function tryCaptureRevisionOrUndefined(
  mount: RootedMountView,
  caller: CallerContext,
  ino: InodeId,
) {
  try {
    return await useWalkedInode(mount.driver.captureRevision(caller, ino))
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOTSUP) return undefined
    throw err
  }
}

function createRevisionBackedStream(
  mount: RootedMountView,
  target: RootedResolvedTarget,
  rev: ContentRoot,
  releaseMountOnce: () => Promise<void>,
): FusedReadStream {
  let closed = false
  return {
    size: rev.size,
    version: {
      file: target.inode.fileIdentity,
      entry: target.entryVersion,
      content: rev.contentVersion,
      metadata: rev.metadataVersion,
    },
    readChunk: (into, offset) => readFromRevision(mount.driver, rev, into, offset),
    close: async () => {
      if (closed) return
      closed = true
      mount.driver.releaseRevision(rev)
      await releaseMountOnce()
    },
  }
}

async function createVersionedFallbackSnapshot(
  mount: RootedMountView,
  target: RootedResolvedTarget,
  maxBytes: number,
  caller: CallerContext,
  releaseMountOnce: () => Promise<void>,
): Promise<FusedReadStream> {
  // Non-revision virtual fallback is capped to <= 64 KiB. A generated file's render is one atomic
  // copy; any other file is verified against its before and after metadata.
  const cap = Math.min(maxBytes, 65_536)
  const rendered = await renderedFile(mount, caller, target.inode.ino, cap)
  if (rendered) {
    await releaseMountOnce()
    return snapshotStream(rendered, toPathStat(target.inode, target.entryVersion).version)
  }
  const before = await mount.driver.getattr(caller, target.inode.ino)
  if (before.size > BigInt(cap)) {
    throw new VfsErrnoError(Errno.ERANGE, `Fallback snapshot exceeds ceiling (${cap})`)
  }
  const snapBuf = new Uint8Array(Number(before.size))
  const snapLen = await mount.driver.readRange(caller, target.inode.ino, 0n, snapBuf)
  const after = await mount.driver.getattr(caller, target.inode.ino)
  if (
    after.contentVersion !== before.contentVersion ||
    after.metadataVersion !== before.metadataVersion
  ) {
    throw new VfsErrnoError(Errno.ESTALE, "File changed while capturing non-revision snapshot")
  }
  const snapshot = snapLen === snapBuf.byteLength ? snapBuf : snapBuf.subarray(0, snapLen)
  await releaseMountOnce()
  return snapshotStream(snapshot, toPathStat(after, target.entryVersion).version)
}

/** A read stream over bytes already captured whole. */
function snapshotStream(snapshot: Uint8Array, version: EntryVersion): FusedReadStream {
  return {
    size: BigInt(snapshot.byteLength),
    version,
    readChunk: async (into, offset) => copyBytesFrom(snapshot, offset, into),
    close: async () => {},
  }
}

/**
 * The whole content of a file its driver generates as it is read, or undefined for a stored
 * file. A generated file reports size 0, so the render, not the size, bounds the read.
 */
async function renderedFile(
  mount: RootedMountView,
  caller: CallerContext,
  ino: InodeId,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  const driver = mount.driver
  const renderFile = driver.renderFile
  if (!renderFile) return undefined
  const bytes = await useWalkedInode(renderFile.call(driver, caller, ino))
  if (bytes.byteLength > maxBytes)
    throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`)
  return bytes
}

/**
 * Open a single-revision streaming reader for the fused readFile RPC (Spec §10.2).
 * Revision-capable drivers stream directly from one pinned revision (zero whole-file buffers);
 * non-revision virtual drivers capture a bounded <=64 KiB version-verified snapshot.
 */
export async function openFusedRevisionStream(
  mount: RootedMountView,
  target: RootedResolvedTarget,
  maxBytes: number,
  caller: CallerContext,
  onReleaseMount: () => Promise<void>,
): Promise<FusedReadStream> {
  let mountReleased = false
  const releaseMountOnce = async (): Promise<void> => {
    if (mountReleased) return
    mountReleased = true
    await onReleaseMount()
  }
  if (target.inode.kind !== NodeKinds.FILE) {
    await releaseMountOnce()
    throw new VfsErrnoError(Errno.EISDIR, "Not a regular file")
  }
  try {
    checkInodeAccess(caller, target.inode, ACCESS_READ, mount.flags)
    requireContent(target.inode, mount.driver.kind)
    const rev = await tryCaptureRevisionOrUndefined(mount, caller, target.inode.ino)
    if (rev) {
      if (rev.size > BigInt(maxBytes)) {
        mount.driver.releaseRevision(rev)
        throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`)
      }
      return createRevisionBackedStream(mount, target, rev, releaseMountOnce)
    }
    return await createVersionedFallbackSnapshot(mount, target, maxBytes, caller, releaseMountOnce)
  } catch (err) {
    await releaseMountOnce()
    throw err
  }
}

async function readFileFromRevision(
  mount: RootedMountView,
  target: RootedResolvedTarget,
  maxBytes: number,
  caller: CallerContext,
): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
  const rev = await useWalkedInode(mount.driver.captureRevision(caller, target.inode.ino))
  try {
    const bytes = await readBoundedBytes(rev.size, maxBytes, (buf) =>
      readFromRevision(mount.driver, rev, buf, 0n),
    )
    return {
      bytes,
      version: {
        file: target.inode.fileIdentity,
        entry: target.entryVersion,
        content: rev.contentVersion,
        metadata: rev.metadataVersion,
      },
    }
  } finally {
    mount.driver.releaseRevision(rev)
  }
}

export async function readFileAtomically(
  mount: RootedMountView,
  target: RootedResolvedTarget,
  maxBytes: number,
  caller: CallerContext,
): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
  if (target.inode.kind !== NodeKinds.FILE)
    throw new VfsErrnoError(Errno.EISDIR, "Not a regular file")
  checkInodeAccess(caller, target.inode, ACCESS_READ, mount.flags)
  requireContent(target.inode, mount.driver.kind)
  try {
    return await readFileFromRevision(mount, target, maxBytes, caller)
  } catch (err) {
    if (!isVfsErrnoError(err) || err.errno !== Errno.ENOTSUP) throw err
  }
  const version = toPathStat(target.inode, target.entryVersion).version
  const rendered = await renderedFile(mount, caller, target.inode.ino, maxBytes)
  if (rendered) return { bytes: rendered, version }
  const bytes = await readBoundedBytes(target.inode.size, maxBytes, (buf) =>
    useWalkedInode(mount.driver.readRange(caller, target.inode.ino, 0n, buf)),
  )
  return { bytes, version }
}

export function createReaddirIterable(
  host: MountRefHost,
  mount: RootedMountView,
  resolveDir: () => Promise<RootedResolvedTarget>,
  pageEntries: number,
  assertLive: () => Promise<void>,
  caller: CallerContext,
): AsyncIterable<readonly DirectoryEntry[]> {
  return {
    [Symbol.asyncIterator]: () =>
      new BoundedReaddirIterator(host, mount, resolveDir, pageEntries, assertLive, caller),
  }
}

class BoundedReaddirIterator implements AsyncIterator<readonly DirectoryEntry[]> {
  private cursor: DirectoryCursor | undefined = {}
  private dirInode: InodeId | undefined
  private retained = false
  private finished = false
  private opChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly host: MountRefHost,
    private readonly mount: RootedMountView,
    private readonly resolveDir: () => Promise<RootedResolvedTarget>,
    private readonly pageEntries: number,
    private readonly assertLive: () => Promise<void>,
    private readonly caller: CallerContext,
  ) {}

  next(): Promise<IteratorResult<readonly DirectoryEntry[]>> {
    return this.runSerialized(() => this.nextInner())
  }

  return(): Promise<IteratorResult<readonly DirectoryEntry[]>> {
    return this.runSerialized(async () => {
      await this.cleanup()
      return { value: undefined, done: true }
    })
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.opChain.then(fn, fn)
    this.opChain = res.then(
      () => undefined,
      () => undefined,
    )
    return res
  }

  private async nextInner(): Promise<IteratorResult<readonly DirectoryEntry[]>> {
    if (this.finished || !this.cursor) return { value: undefined, done: true }
    try {
      await this.assertLive()
      await this.ensureOpened()
      const page = await this.mount.driver.readDirectory(
        this.caller,
        this.dirInode!,
        this.cursor,
        this.pageEntries,
      )
      this.cursor = page.done ? undefined : page.nextCursor
      if (page.done) await this.cleanup()
      if (page.entries.length === 0 && page.done) return { value: undefined, done: true }
      return { value: page.entries, done: false }
    } catch (err) {
      await this.cleanup()
      throw err
    }
  }

  private async ensureOpened(): Promise<void> {
    if (this.dirInode !== undefined) return
    const target = await this.resolveDir()
    if (target.inode.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
    }
    checkInodeAccess(this.caller, target.inode, ACCESS_READ, this.mount.flags)
    this.dirInode = target.inode.ino
    this.host.retainMountRef(this.mount.id)
    this.mount.driver.retainOpen(this.dirInode, target.inode)
    this.retained = true
  }

  private async cleanup(): Promise<void> {
    if (this.finished) return
    this.finished = true
    if (this.cursor) {
      this.mount.driver.closeDirectoryCursor?.(this.cursor)
      this.cursor = undefined
    }
    if (!this.retained) return
    this.retained = false
    if (this.dirInode !== undefined) this.mount.driver.releaseOpen(this.dirInode)
    await this.host.releaseMountRef(this.mount.id)
  }
}
