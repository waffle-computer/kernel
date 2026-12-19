import { Errno, VfsErrnoError } from "../errno.js"
import { VfsError, VfsErrorCode } from "../runtime-error.js"
import {
  BLOCK_SIZE,
  MAX_FILE_SIZE,
  type InodeRecord,
  type PendingFile,
  type PendingIdentity,
  type PendingOptions,
} from "../types.js"

/** The resolved identity crosses the mutation turn, never an open file or a path grant. */
export class ContentPending extends VfsError {
  readonly file: PendingFile
  constructor(
    readonly inode: InodeRecord,
    vfs: string,
  ) {
    super(VfsErrorCode.ContentPending, vfs, "File content is pending")
    this.file = {
      ino: inode.ino,
      version: { file: inode.fileIdentity, content: inode.contentVersion },
      size: inode.size,
      sha256: inode.pendingDigest!,
    }
  }
}

export function requireContent(inode: InodeRecord, vfs: string): void {
  if (inode.pendingDigest !== undefined) throw new ContentPending(inode, vfs)
}

export function refusePending(): never {
  throw new VfsErrnoError(Errno.EIO, "Cannot read or modify pending bytes")
}

export function validatePending({ mode, size, sha256 }: PendingOptions): void {
  if (
    !Number.isInteger(mode) ||
    mode < 0 ||
    mode > 0o7777 ||
    typeof size !== "bigint" ||
    size < 0n ||
    size > MAX_FILE_SIZE ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(sha256)
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid pending mode, size or SHA-256")
  }
}

export function pendingBlocks(size: bigint): bigint {
  const block = BigInt(BLOCK_SIZE)
  return ((size + block - 1n) / block) * BigInt(BLOCK_SIZE / 512)
}

/** An unsynced creation can lose its name and have its inode and generation reused after a crash. */
export function pendingKey({ ino, version }: PendingIdentity): string {
  return JSON.stringify([ino.toString(), version.file, version.content])
}

export function verifyFill(
  target: InodeRecord,
  file: PendingIdentity,
  size: bigint,
  digest: string,
): void {
  if (
    target.ino !== file.ino ||
    target.fileIdentity !== file.version.file ||
    target.contentVersion !== file.version.content ||
    !target.pendingDigest ||
    !target.nlink
  ) {
    throw new VfsErrnoError(Errno.ESTALE, "File is no longer pending")
  }
  if (target.size !== size || target.pendingDigest !== digest) {
    throw new VfsErrnoError(Errno.EIO, "Pending size or SHA-256 mismatch")
  }
}
