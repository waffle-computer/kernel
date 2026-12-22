import { CorruptDiskError, copyBytes, type ReadonlyBytes } from "./format.js"
import { VfsErrorCode } from "../shared/error-code.js"

// Canonical big-endian fixed-width numeric + length-delimited byte key codecs (Spec Section 6).
// Unsigned lexicographic comparison never collides across namespaces or variable-length names.

export const KeyTag = Object.freeze({
  INODE: 1,
  DIR_ENTRY: 2,
  FILE_BLOCK: 3,
  REVERSE_LINK: 4,
  ORPHAN: 5,
  STAGE: 6,
  RETIRING_TREE: 7,
  RECEIPT: 8,
  EXTENT: 9,
  FREE_INTERVAL: 10,
  RESERVED_INTERVAL: 11,
} as const)

// Every key starts with its tag byte. The offsets below are from the start of the key.
const TAG_BYTES = 1
const ID_BYTES = 8
const LENGTH_BYTES = 4
const ID_OFFSET = TAG_BYTES
const U64_KEY_BYTES = ID_OFFSET + ID_BYTES
const DIR_NAME_LENGTH_OFFSET = U64_KEY_BYTES
const DIR_NAME_OFFSET = DIR_NAME_LENGTH_OFFSET + LENGTH_BYTES
const BLOCK_PAGE_OFFSET = U64_KEY_BYTES
const BLOCK_KEY_BYTES = BLOCK_PAGE_OFFSET + ID_BYTES
const LINK_PARENT_OFFSET = U64_KEY_BYTES
const LINK_NAME_LENGTH_OFFSET = LINK_PARENT_OFFSET + ID_BYTES
const LINK_NAME_OFFSET = LINK_NAME_LENGTH_OFFSET + LENGTH_BYTES
const BYTES_LENGTH_OFFSET = TAG_BYTES
const BYTES_PAYLOAD_OFFSET = BYTES_LENGTH_OFFSET + LENGTH_BYTES

export function encodeU64Key(tag: number, id: bigint): Uint8Array {
  const out = new Uint8Array(U64_KEY_BYTES)
  out[0] = tag
  new DataView(out.buffer).setBigUint64(ID_OFFSET, id, false)
  return out
}

export function decodeU64Key(key: ReadonlyBytes, expectedTag: number): bigint {
  if (key.byteLength !== U64_KEY_BYTES || key[0] !== expectedTag) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Invalid u64 key")
  }
  return readU64BE(key, ID_OFFSET)
}

export function encodeDirEntryKey(dirIno: bigint, name: Uint8Array): Uint8Array {
  const out = new Uint8Array(DIR_NAME_OFFSET + name.byteLength)
  const view = new DataView(out.buffer)
  out[0] = KeyTag.DIR_ENTRY
  view.setBigUint64(ID_OFFSET, dirIno, false)
  view.setUint32(DIR_NAME_LENGTH_OFFSET, name.byteLength, false)
  out.set(name, DIR_NAME_OFFSET)
  return out
}

export function encodeDirEntryPrefix(dirIno: bigint): Uint8Array {
  return encodeU64Key(KeyTag.DIR_ENTRY, dirIno)
}

function readU32BE(bytes: ReadonlyBytes, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  )
}

function readU64BE(bytes: ReadonlyBytes, offset: number): bigint {
  return (BigInt(readU32BE(bytes, offset)) << 32n) | BigInt(readU32BE(bytes, offset + 4))
}

export function decodeDirEntryName(key: ReadonlyBytes): Uint8Array {
  if (key.byteLength < DIR_NAME_OFFSET || key[0] !== KeyTag.DIR_ENTRY) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Truncated directory entry key")
  }
  const len = readU32BE(key, DIR_NAME_LENGTH_OFFSET)
  if (DIR_NAME_OFFSET + len !== key.byteLength) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Directory entry key length mismatch")
  }
  return copyBytes(key, DIR_NAME_OFFSET, DIR_NAME_OFFSET + len)
}

export function encodeFileBlockKey(ino: bigint, logicalPage: bigint): Uint8Array {
  const out = new Uint8Array(BLOCK_KEY_BYTES)
  const view = new DataView(out.buffer)
  out[0] = KeyTag.FILE_BLOCK
  view.setBigUint64(ID_OFFSET, ino, false)
  view.setBigUint64(BLOCK_PAGE_OFFSET, logicalPage, false)
  return out
}

export function encodeFileBlockPrefix(ino: bigint): Uint8Array {
  return encodeU64Key(KeyTag.FILE_BLOCK, ino)
}

export function decodeFileBlockPage(key: ReadonlyBytes): bigint {
  if (key.byteLength !== BLOCK_KEY_BYTES || key[0] !== KeyTag.FILE_BLOCK) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Invalid file block key length")
  }
  return readU64BE(key, BLOCK_PAGE_OFFSET)
}

export function encodeReverseLinkKey(
  childIno: bigint,
  parentIno: bigint,
  name: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(LINK_NAME_OFFSET + name.byteLength)
  const view = new DataView(out.buffer)
  out[0] = KeyTag.REVERSE_LINK
  view.setBigUint64(ID_OFFSET, childIno, false)
  view.setBigUint64(LINK_PARENT_OFFSET, parentIno, false)
  view.setUint32(LINK_NAME_LENGTH_OFFSET, name.byteLength, false)
  out.set(name, LINK_NAME_OFFSET)
  return out
}

export function encodeReverseLinkPrefix(childIno: bigint): Uint8Array {
  return encodeU64Key(KeyTag.REVERSE_LINK, childIno)
}

export function decodeReverseLinkKey(key: ReadonlyBytes): {
  readonly parentIno: bigint
  readonly name: Uint8Array
} {
  if (key.byteLength < LINK_NAME_OFFSET || key[0] !== KeyTag.REVERSE_LINK) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Truncated reverse link key")
  }
  const parentIno = readU64BE(key, LINK_PARENT_OFFSET)
  const len = readU32BE(key, LINK_NAME_LENGTH_OFFSET)
  if (LINK_NAME_OFFSET + len !== key.byteLength) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Reverse link key length mismatch")
  }
  return { parentIno, name: copyBytes(key, LINK_NAME_OFFSET, LINK_NAME_OFFSET + len) }
}

export function encodeBytesKey(tag: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(BYTES_PAYLOAD_OFFSET + payload.byteLength)
  out[0] = tag
  new DataView(out.buffer).setUint32(BYTES_LENGTH_OFFSET, payload.byteLength, false)
  out.set(payload, BYTES_PAYLOAD_OFFSET)
  return out
}

export function validateDiskfsKey(key: ReadonlyBytes): void {
  if (key.byteLength === 0) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Empty DiskFS key")
  }
  const tag = key[0]!
  switch (tag) {
    case KeyTag.INODE:
    case KeyTag.ORPHAN:
    case KeyTag.STAGE:
    case KeyTag.RETIRING_TREE:
    case KeyTag.EXTENT:
    case KeyTag.FREE_INTERVAL:
    case KeyTag.RESERVED_INTERVAL:
      if (key.byteLength !== U64_KEY_BYTES) {
        throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Invalid u64 DiskFS key length")
      }
      return
    case KeyTag.FILE_BLOCK:
      if (key.byteLength !== BLOCK_KEY_BYTES) {
        throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Invalid file block DiskFS key length")
      }
      return
    case KeyTag.DIR_ENTRY: {
      if (
        key.byteLength < DIR_NAME_OFFSET ||
        DIR_NAME_OFFSET + readU32BE(key, DIR_NAME_LENGTH_OFFSET) !== key.byteLength
      ) {
        throw new CorruptDiskError(
          VfsErrorCode.CorruptDisk,
          "Invalid directory entry DiskFS key length",
        )
      }
      return
    }
    case KeyTag.REVERSE_LINK: {
      if (
        key.byteLength < LINK_NAME_OFFSET ||
        LINK_NAME_OFFSET + readU32BE(key, LINK_NAME_LENGTH_OFFSET) !== key.byteLength
      ) {
        throw new CorruptDiskError(
          VfsErrorCode.CorruptDisk,
          "Invalid reverse link DiskFS key length",
        )
      }
      return
    }
    case KeyTag.RECEIPT: {
      if (
        key.byteLength < BYTES_PAYLOAD_OFFSET ||
        BYTES_PAYLOAD_OFFSET + readU32BE(key, BYTES_LENGTH_OFFSET) !== key.byteLength
      ) {
        throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Invalid receipt DiskFS key length")
      }
      return
    }
    default:
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, `Unknown DiskFS key tag: ${key[0]}`)
  }
}

export function hasKeyPrefix(key: Uint8Array, prefix: Uint8Array): boolean {
  if (key.byteLength < prefix.byteLength) return false
  for (let i = 0; i < prefix.byteLength; i++) {
    if (key[i] !== prefix[i]) return false
  }
  return true
}
