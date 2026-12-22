import { NodeKinds } from "../../core/node-kinds.js"
import { FALLBACK_TIMEZONE, validateExplicitTimeZone } from "../../core/tz/index.js"
import { objectFreeze } from "../../proc/intrinsics/core.js"
import { bytesEqual, isDot } from "../bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { EntryVersion, InodeId, InodeRecord, ReadlinkResult } from "../types.js"

const VirtualInodeKind = objectFreeze({
  LOCALTIME: "localtime",
  ETC_PARENT: "etc-parent",
} as const)

const utf8Encoder = new TextEncoder()

/** Canonical directory name and path for `/etc`. */
const VIRTUAL_ETC_NAME = "etc" as const
export const VIRTUAL_ETC_PATH = "/etc" as const
export const VIRTUAL_ETC_NAME_BYTES: Uint8Array = utf8Encoder.encode(VIRTUAL_ETC_NAME)

/** Canonical leaf name and path for `/etc/localtime`. */
export const VIRTUAL_LOCALTIME_NAME = "localtime" as const
export const VIRTUAL_LOCALTIME_PATH = "/etc/localtime" as const
const VIRTUAL_LOCALTIME_NAME_BYTES: Uint8Array = utf8Encoder.encode(VIRTUAL_LOCALTIME_NAME)

/** Default mount path for the read-only IANA zoneinfo filesystem. */
const ZONEINFO_MOUNT_PATH = "/usr/share/zoneinfo" as const

/**
 * Inode numbers reported in metadata for virtual `/etc/localtime` and the internal missing-`/etc`
 * parent sentinel. Virtual identity is carried explicitly via `InodeRecord.virtualKind`, never
 * inferred from raw inode numbers.
 */
export const VIRTUAL_LOCALTIME_INO: InodeId = 0x7fff_fff9n
export const VIRTUAL_ETC_DIR_INO: InodeId = 0x7fff_fff8n

const SYMLINK_MODE = 0o777
const VIRTUAL_ETC_MODE = 0o755
const ROOT_UID = 0
const ROOT_GID = 0

/** True iff `record` is the virtual `/etc/localtime` symlink inode. */
export function isVirtualLocaltimeRecord(
  record: Pick<InodeRecord, "virtualKind"> | undefined,
): boolean {
  return record?.virtualKind === VirtualInodeKind.LOCALTIME
}

/** True iff `record` is the internal sentinel representing a missing physical `/etc` parent. */
export function isVirtualEtcParentRecord(
  record: Pick<InodeRecord, "virtualKind"> | undefined,
): boolean {
  return record?.virtualKind === VirtualInodeKind.ETC_PARENT
}

/** True iff `entryName` is the exact `"etc"` byte sequence. */
export function isEtcComponent(entryName: Uint8Array): boolean {
  return bytesEqual(entryName, VIRTUAL_ETC_NAME_BYTES)
}

/** True iff `entryName` is the exact `"localtime"` byte sequence. */
export function isLocaltimeComponent(entryName: Uint8Array): boolean {
  return bytesEqual(entryName, VIRTUAL_LOCALTIME_NAME_BYTES)
}

/**
 * When physical `/etc` is absent at `/`, checks whether `rest`, the names left with the next one
 * last, selects `"localtime"` after zero or more `"."` segments (rejecting missing intermediates
 * and `".."`). Returns the index of `"localtime"` in `rest`, or `-1` if it does not match.
 */
export function matchMissingEtcLocaltime(rest: readonly Uint8Array[]): number {
  for (let index = rest.length - 1; index >= 0; index -= 1) {
    const component = rest[index]!
    if (isDot(component)) continue
    return isLocaltimeComponent(component) ? index : -1
  }
  return -1
}

/** Synthetic parent record for a missing physical `/etc` during bare-root mutation checks. */
export function virtualEtcParentRecord(dev: bigint): InodeRecord {
  return {
    ino: VIRTUAL_ETC_DIR_INO,
    dev,
    kind: NodeKinds.DIRECTORY,
    mode: VIRTUAL_ETC_MODE,
    uid: ROOT_UID,
    gid: ROOT_GID,
    nlink: 2n,
    size: 0n,
    blocks: 0n,
    atimeNs: 0n,
    mtimeNs: 0n,
    ctimeNs: 0n,
    fileIdentity: "virtual:etc:parent",
    contentVersion: "virtual:etc:c",
    metadataVersion: "virtual:etc:m",
    dirRevision: 1n,
    inodeSealed: true,
    treeSealed: true,
    readOnly: true,
    virtualKind: VirtualInodeKind.ETC_PARENT,
  }
}

/**
 * Per-filesystem immutable view of the virtual `/etc/localtime` fallback symlink.
 * Strictly owned per `VfsEngine` instance (zero module globals, zero OPFS persistence).
 */
export class VirtualLocaltimeView {
  readonly timezone: string
  readonly targetPath: string
  readonly targetBytes: Uint8Array
  readonly entryVersion: string
  readonly fileIdentity: string
  readonly contentVersion: string
  readonly metadataVersion: string

  constructor(timezone: string = FALLBACK_TIMEZONE) {
    const validated = validateExplicitTimeZone(timezone)
    this.timezone = validated
    this.targetPath = `${ZONEINFO_MOUNT_PATH}/${validated}`
    this.targetBytes = utf8Encoder.encode(this.targetPath)
    this.entryVersion = `virtual:localtime:e:${validated}`
    this.fileIdentity = `virtual:localtime:${validated}`
    this.contentVersion = `virtual:localtime:c:${validated}`
    this.metadataVersion = `virtual:localtime:m:${validated}`
  }

  /** Virtual symlink metadata record for `lstat`, `fstat`, and `O_PATH | O_NOFOLLOW`. */
  inodeRecord(dev: bigint): InodeRecord {
    return {
      ino: VIRTUAL_LOCALTIME_INO,
      dev,
      kind: NodeKinds.SYMLINK,
      mode: SYMLINK_MODE,
      uid: ROOT_UID,
      gid: ROOT_GID,
      nlink: 1n,
      size: BigInt(this.targetBytes.byteLength),
      blocks: 0n,
      atimeNs: 0n,
      mtimeNs: 0n,
      ctimeNs: 0n,
      fileIdentity: this.fileIdentity,
      contentVersion: this.contentVersion,
      metadataVersion: this.metadataVersion,
      dirRevision: 1n,
      inodeSealed: true,
      treeSealed: true,
      readOnly: true,
      virtualKind: VirtualInodeKind.LOCALTIME,
    }
  }

  /** Fresh copy of the virtual symlink target bytes. */
  readlink(): ReadlinkResult {
    return { target: new Uint8Array(this.targetBytes), magicLink: false }
  }

  /** Exact entry version for optimistic `ifVersion` checks on `replaceSymlink`. */
  version(linkChainTag = ""): EntryVersion {
    return {
      file: this.fileIdentity,
      content: this.contentVersion,
      metadata: this.metadataVersion,
      entry: linkChainTag ? `${this.entryVersion}${linkChainTag}` : this.entryVersion,
    }
  }

  /** Verifies an `ifVersion` condition against the virtual `/etc/localtime` entry. */
  assertVersionMatches(expected: EntryVersion, linkChainTag = ""): void {
    const current = this.version(linkChainTag)
    if (
      expected.file !== current.file ||
      expected.content !== current.content ||
      expected.metadata !== current.metadata ||
      expected.entry !== current.entry
    ) {
      throw new VfsErrnoError(Errno.ESTALE, "Entry version mismatch")
    }
  }
}
