import { STATFS_RECORD_BYTES } from "../../core/wasi/system-records.js"
import { BLOCK_SIZE, NAME_MAX, type MountFlags } from "../types.js"

/**
 * Filesystem types by their `statfs` `f_type`, as `linux/magic.h` and the filesystems' own sources
 * define them: Waffle's own filesystems report the Linux type they stand in for, and a host mount
 * reports the host's. `hostfs-fs-types.test.ts` pins every value.
 */
export const FsMagic = Object.freeze({
  PROC: 0x9fa0n,
  DEVPTS: 0x1cd1n,
  PIPEFS: 0x50495045n,
  SOCKFS: 0x534f434bn,
  ANON_INODE_FS: 0x09041934n,
  EXT4: 0xef53n,
  XFS: 0x58465342n,
  BTRFS: 0x9123683en,
  TMPFS: 0x01021994n,
  OVERLAY: 0x794c7630n,
  ZFS: 0x2fc12fc1n,
  F2FS: 0xf2f52010n,
  BCACHEFS: 0xca451a4en,
  VFAT: 0x4d44n,
  EXFAT: 0x2011bab0n,
  NTFS3: 0x7366746en,
  SQUASHFS: 0x73717368n,
  EROFS: 0xe0f5e1e2n,
  ISO9660: 0x9660n,
  NFS: 0x6969n,
  CIFS: 0xff534d42n,
  SMB2: 0xfe534d42n,
  V9FS: 0x01021997n,
  FUSE: 0x65735546n,
} as const)

/**
 * What a filesystem driver reports about the filesystem an inode lives on: Linux's `kstatfs`
 * without the identity and flags, which the mount supplies.
 */
export interface FilesystemUsage {
  readonly type: bigint
  readonly blockSize: number
  readonly blocks: bigint
  readonly freeBlocks: bigint
  readonly availableBlocks: bigint
  readonly files: bigint
  readonly freeFiles: bigint
  readonly nameMax: number
}

/** A whole `statfs` answer: the usage, the filesystem's identity and the mount's flags. */
export interface FilesystemStatus {
  readonly usage: FilesystemUsage
  /** `f_fsid`, the device number the filesystem's files report, as Linux's `simple_statfs`. */
  readonly fsid: bigint
  /** `StatfsFlag` bits. */
  readonly flags: number
}

/** Linux's `ST_*` bits (`sys/statvfs.h`) that `statfs` reports in `f_flags`. */
export const StatfsFlag = Object.freeze({
  RDONLY: 1,
  NODEV: 4,
  NOEXEC: 8,
  /** `f_flags` is filled in, which Linux sets on every answer. */
  VALID: 0x20,
} as const)

/** A filesystem that stores nothing, as Linux's `simple_statfs` reports it: page-sized blocks. */
export function pseudoFilesystem(type: bigint): FilesystemUsage {
  return {
    type,
    blockSize: BLOCK_SIZE,
    blocks: 0n,
    freeBlocks: 0n,
    availableBlocks: 0n,
    files: 0n,
    freeFiles: 0n,
    nameMax: NAME_MAX,
  }
}

/** `f_flags` for a mount with `flags`, as Linux's `calculate_f_flags`. */
export function statfsFlags(flags: MountFlags): number {
  return (
    StatfsFlag.VALID |
    (flags.readOnly ? StatfsFlag.RDONLY : 0) |
    (flags.nodev ? StatfsFlag.NODEV : 0) |
    (flags.noexec ? StatfsFlag.NOEXEC : 0)
  )
}

/** Byte offsets in musl's wasm32 `struct statfs`. */
const StatfsField = Object.freeze({
  TYPE: 0,
  BLOCK_SIZE: 4,
  BLOCKS: 8,
  FREE_BLOCKS: 16,
  AVAILABLE_BLOCKS: 24,
  FILES: 32,
  FREE_FILES: 40,
  FSID_LOW: 48,
  FSID_HIGH: 52,
  NAME_MAX: 56,
  FRAGMENT_SIZE: 60,
  FLAGS: 64,
} as const)

const U32_MASK = 0xffff_ffffn
const U32_BITS = 32n

/**
 * Write `status` as the record `runtime_fs.fd_statfs` returns: musl's wasm32 `struct statfs`, with
 * `f_frsize` equal to `f_bsize` and the spare words and padding zero. Returns its length.
 */
export function encodeStatfs(status: FilesystemStatus, out: Uint8Array): number {
  const { usage, fsid, flags } = status
  const record = out.subarray(0, STATFS_RECORD_BYTES)
  record.fill(0)
  const view = new DataView(record.buffer, record.byteOffset, STATFS_RECORD_BYTES)
  view.setUint32(StatfsField.TYPE, Number(usage.type), true)
  view.setUint32(StatfsField.BLOCK_SIZE, usage.blockSize, true)
  view.setBigUint64(StatfsField.BLOCKS, usage.blocks, true)
  view.setBigUint64(StatfsField.FREE_BLOCKS, usage.freeBlocks, true)
  view.setBigUint64(StatfsField.AVAILABLE_BLOCKS, usage.availableBlocks, true)
  view.setBigUint64(StatfsField.FILES, usage.files, true)
  view.setBigUint64(StatfsField.FREE_FILES, usage.freeFiles, true)
  view.setUint32(StatfsField.FSID_LOW, Number(fsid & U32_MASK), true)
  view.setUint32(StatfsField.FSID_HIGH, Number((fsid >> U32_BITS) & U32_MASK), true)
  view.setUint32(StatfsField.NAME_MAX, usage.nameMax, true)
  view.setUint32(StatfsField.FRAGMENT_SIZE, usage.blockSize, true)
  view.setUint32(StatfsField.FLAGS, flags, true)
  return STATFS_RECORD_BYTES
}
