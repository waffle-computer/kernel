import { bytesEqual } from "../bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { BLOCK_SIZE } from "../types.js"
import { crc32 } from "./crc32.js"
import { VfsErrorCode } from "../shared/error-code.js"

const SUPERBLOCK_MAGIC = new Uint8Array([0x57, 0x41, 0x46, 0x46, 0x4c, 0x45, 0x46, 0x53]) // "WAFFLEFS"
export const FORMAT_MAJOR_V1 = 1
export const SUPERBLOCK_HEADER_LENGTH = 96
export const EXTENT_SIZE = 8 * 1024 * 1024 // 8 MiB
export const BLOCKS_PER_EXTENT = EXTENT_SIZE / BLOCK_SIZE // 2048
export const NULL_PBN = 0xffff_ffff_ffff_ffffn
export const MAX_EXTENT_ID = 0xffff_ffff

/**
 * Where `meta` keeps the open-intent token, past its two superblock slots. Each opener writes and
 * flushes its own random token there before its first change to the volume, so an owner that let
 * go of the volume can tell whether anyone changed it since.
 */
export const OPEN_INTENT_OFFSET = 2 * BLOCK_SIZE
export const OPEN_INTENT_BYTES = 16

/**
 * What `meta` holds in place of the first half of a token until the first format has finished. It
 * is flushed before anything else is written, and a token replaces it once the first superblock is
 * flushed, before the volume takes any other change. No token begins like it, see
 * `openIntentToken`, so a volume that finished its format never holds it.
 */
const UNFINISHED_FORMAT = new TextEncoder().encode("WAFFMKFS")

/** A token from random bytes. Its first byte is never ASCII, unlike the marker's. */
export function openIntentToken(random: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  random[0] = random[0]! | 0x80
  return random
}

/**
 * The record the first format of a volume starts with: the marker, then the second half of the
 * opener's token. That half stays when only a part of the token replaces the marker, so no two
 * volumes ever hold the same record.
 */
export function unfinishedFormatRecord(token: Uint8Array): Uint8Array {
  const record = token.slice()
  record.set(UNFINISHED_FORMAT)
  return record
}

/** What `meta` says about a volume's first format. */
export const FirstFormat = {
  /** No format got as far as an extent file, unless the volume has one: then `meta` is damaged. */
  NOT_STARTED: "not-started",
  /** One started and never finished, so formatting the volume again loses nothing. */
  UNFINISHED: "unfinished",
  /** The volume may have held data, whatever its slots look like now. */
  FINISHED: "finished",
} as const
export type FirstFormat = (typeof FirstFormat)[keyof typeof FirstFormat]

/**
 * Judge `meta` from its slots and the record after them, with zeros past the end of the file. A
 * format never touches the second slot, and flushes its whole record before anything else. So a
 * torn first slot needs the whole marker, and only with both slots empty may the marker itself
 * have been cut short.
 */
export function firstFormatOf(
  slot0: Uint8Array,
  slot1: Uint8Array,
  record: Uint8Array,
): FirstFormat {
  if (!isAllZeroBytes(slot1) || decodeSuperblockSlot(slot0)) return FirstFormat.FINISHED
  if (bytesEqual(record.subarray(0, UNFINISHED_FORMAT.byteLength), UNFINISHED_FORMAT))
    return FirstFormat.UNFINISHED
  const cutShort = record.every((byte, at) => byte === 0 || byte === UNFINISHED_FORMAT[at])
  return cutShort && isAllZeroBytes(slot0) ? FirstFormat.NOT_STARTED : FirstFormat.FINISHED
}

const MAX_COMMIT_SEQUENCE = 0xffff_ffff_ffff_fffen
/** One past the last version 1 PBN: 43 address bits. */
const MAX_HIGH_WATER_MARK = 1n << 43n

export const LifecycleState = Object.freeze({
  ACTIVE: 1,
  DELETING: 2,
  DELETED: 3,
} as const)

type LifecycleCode = (typeof LifecycleState)[keyof typeof LifecycleState]

/** Older readers would mistake missing content for a sparse file. */
const PENDING_CONTENT = 1 << 0
export const SUPPORTED_COMPAT_FEATURES = 0
export const SUPPORTED_RO_COMPAT_FEATURES = 0
export const SUPPORTED_INCOMPAT_FEATURES = PENDING_CONTENT

export interface BlockAddress {
  readonly extent: number // checked u32
  readonly block: number // 0..2047
}

/**
 * Bytes a caller may read but not write or alias. The B-tree lends its cached entry bytes without
 * copying, and revision pins share those cached nodes, so a write would corrupt both. There is no
 * `buffer`, no mutator and no callback that would hand out the underlying array. Use `readView`
 * to decode and `copyBytes` for an owned copy.
 *
 * Scope: this stops accidental writes by our own code at compile time. It does not try to stop a
 * deliberate escape (`instanceof`/`ArrayBuffer.isView` narrowing, assignment to a writable index
 * signature, or a hand-built look-alike object); TypeScript cannot express that ownership and the
 * only producers are the B-tree's own cached Uint8Arrays.
 */
export interface ReadonlyBytes {
  readonly byteLength: number
  readonly [index: number]: number
}

/** The DataView getters decoders need. The view's buffer and setters stay out of reach. */
export interface ReadonlyByteView {
  getUint16(offset: number, littleEndian?: boolean): number
  getUint32(offset: number, littleEndian?: boolean): number
  getBigUint64(offset: number, littleEndian?: boolean): bigint
}

/** Read lent bytes without copying them. Lent bytes are always a Uint8Array underneath. */
export function readView(bytes: ReadonlyBytes): ReadonlyByteView {
  const array = bytes as Uint8Array
  return new DataView(array.buffer, array.byteOffset, array.byteLength)
}

/**
 * An owned copy of lent bytes, optionally a `[start, end)` range. The Uint8Array constructor always copies, even when the lent array
 * is a Node `Buffer`, whose `slice()` would return a view into the cache instead.
 */
export function copyBytes(bytes: ReadonlyBytes, start?: number, end?: number): Uint8Array {
  return new Uint8Array((bytes as Uint8Array).subarray(start, end))
}

export interface PhysicalRef {
  readonly pbn: bigint
  readonly incarnation: bigint
  readonly crc: number
}

export const NULL_PHYSICAL_REF: PhysicalRef = Object.freeze({
  pbn: NULL_PBN,
  incarnation: 0n,
  crc: 0,
})

export interface SuperblockEnvelope {
  readonly majorVersion: number
  readonly headerLength: number
  readonly uuid: Uint8Array // 16 bytes
  readonly commitSequence: bigint
  readonly rootRef: PhysicalRef
  readonly blockSize: number
  readonly extentSize: number
  readonly compatFeatures: number
  readonly highWaterMark: bigint
  readonly roCompatFeatures: number
  readonly incompatFeatures: number
  readonly lifecycle: LifecycleCode
}

/** Why a volume's bytes cannot be mounted: damaged, from a newer format, or deleting. */
export type CorruptDiskCode =
  | typeof VfsErrorCode.CorruptDisk
  | typeof VfsErrorCode.UnsupportedFormat
  | "DELETED_WORKSPACE"

/**
 * Bytes or files a volume needs are structurally invalid or missing. `CORRUPT_DISK` is the verdict
 * `workspaces.eraseCorrupt` erases on, so it is raised only from what was read, never to wrap a
 * failed read: I/O, availability and handoff failures keep their own errors.
 */
export class CorruptDiskError extends VfsErrnoError {
  readonly code: CorruptDiskCode

  constructor(code: CorruptDiskCode, message: string) {
    super(Errno.EIO, message)
    this.code = code
  }
}

/** Pack (extent, block) into u64 PBN with upper 21 bits strictly zero (Spec Section 6.1). */
export function packPbn(address: BlockAddress): bigint {
  if (!Number.isInteger(address.extent) || address.extent < 0 || address.extent > MAX_EXTENT_ID) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid extent id: ${address.extent}`)
  }
  if (!Number.isInteger(address.block) || address.block < 0 || address.block >= BLOCKS_PER_EXTENT) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid block index: ${address.block}`)
  }
  return (BigInt(address.extent) << 11n) | BigInt(address.block)
}

/** Decode and validate a u64 PBN (rejects NULL_PBN and nonzero upper 21 bits). */
export function unpackPbn(pbn: bigint): BlockAddress {
  if (pbn === NULL_PBN)
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Cannot unpack NULL_PBN")
  if (pbn < 0n || pbn >> 43n !== 0n) {
    throw new CorruptDiskError(
      VfsErrorCode.CorruptDisk,
      `PBN upper 21 bits nonzero: ${pbn.toString(16)}`,
    )
  }
  return {
    extent: Number(pbn >> 11n),
    block: Number(pbn & 0x7ffn),
  }
}

export function isAllZeroBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] !== 0) return false
  }
  return true
}

function crc32SuperblockSlot(slot: Uint8Array): number {
  // Spec §6.1: whole-slot 4,096-byte CRC-32 with the 4-byte checksum field at [4092..4095] zeroed.
  const copy = new Uint8Array(slot)
  copy[BLOCK_SIZE - 4] = 0
  copy[BLOCK_SIZE - 3] = 0
  copy[BLOCK_SIZE - 2] = 0
  copy[BLOCK_SIZE - 1] = 0
  return crc32(copy, 0, BLOCK_SIZE)
}

/** Encode a 4 KiB superblock slot with exact Section 6.1 offsets and 4,096-byte zeroed-CRC checksum. */
export function encodeSuperblockSlot(env: SuperblockEnvelope): Uint8Array {
  if (env.uuid.byteLength !== 16 || isAllZeroBytes(env.uuid)) {
    throw new VfsErrnoError(Errno.EINVAL, "UUID must be 16 non-zero bytes")
  }
  if (env.commitSequence > MAX_COMMIT_SEQUENCE) {
    throw new VfsErrnoError(Errno.ERANGE, "Commit sequence overflow")
  }
  if (env.lifecycle === LifecycleState.ACTIVE && env.rootRef.pbn === NULL_PBN) {
    throw new VfsErrnoError(Errno.EINVAL, "ACTIVE superblock requires a valid root reference")
  }
  if (
    env.lifecycle !== LifecycleState.ACTIVE &&
    (env.rootRef.pbn !== 0n || env.rootRef.incarnation !== 0n || env.rootRef.crc !== 0)
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "Non-ACTIVE superblock must have zero root fields")
  }

  const slot = new Uint8Array(BLOCK_SIZE)
  const view = new DataView(slot.buffer, slot.byteOffset, slot.byteLength)
  slot.set(SUPERBLOCK_MAGIC, 0)
  view.setUint32(8, env.majorVersion, true)
  view.setUint32(12, env.headerLength, true)
  slot.set(env.uuid, 16)
  view.setBigUint64(32, env.commitSequence, true)
  view.setBigUint64(40, env.rootRef.pbn, true)
  view.setBigUint64(48, env.rootRef.incarnation, true)
  view.setUint32(56, env.rootRef.crc >>> 0, true)
  view.setUint32(60, env.blockSize, true)
  view.setUint32(64, env.extentSize, true)
  view.setUint32(68, env.compatFeatures >>> 0, true)
  view.setBigUint64(72, env.highWaterMark, true)
  view.setUint32(80, env.roCompatFeatures >>> 0, true)
  view.setUint32(84, env.incompatFeatures >>> 0, true)
  view.setUint32(88, env.lifecycle, true)
  view.setUint32(92, 0, true)
  const checksum = crc32(slot, 0, BLOCK_SIZE)
  view.setUint32(BLOCK_SIZE - 4, checksum, true)
  return slot
}

/** A recognizable slot: its envelope plus whether its reserved bytes 92..4091 are all zero. */
export interface DecodedSuperblock extends SuperblockEnvelope {
  readonly reservedZero: boolean
}

/** The reserved word at 92 and the reserved space after the fixed header, up to the CRC. */
const RESERVED_START = 92

function isZeroRange(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (bytes[i] !== 0) return false
  }
  return true
}

/**
 * Decode and CRC-verify a 4 KiB superblock slot BEFORE semantic version/feature/lifecycle checks
 * so selectSuperblock never silently bypasses a newer CRC-valid slot (Spec Section 6.1). Only a
 * wrong length, magic or CRC makes a slot unrecognizable (torn); everything else is judged by
 * `slotDefect`.
 */
export function decodeSuperblockSlot(slot: Uint8Array): DecodedSuperblock | undefined {
  if (slot.byteLength !== BLOCK_SIZE) return undefined
  for (let i = 0; i < SUPERBLOCK_MAGIC.byteLength; i++) {
    if (slot[i] !== SUPERBLOCK_MAGIC[i]) return undefined
  }
  const view = new DataView(slot.buffer, slot.byteOffset, slot.byteLength)
  const storedCrc = view.getUint32(BLOCK_SIZE - 4, true)
  const actualCrc = crc32SuperblockSlot(slot)
  if (storedCrc !== actualCrc) return undefined
  return {
    majorVersion: view.getUint32(8, true),
    headerLength: view.getUint32(12, true),
    uuid: slot.slice(16, 32),
    commitSequence: view.getBigUint64(32, true),
    rootRef: {
      pbn: view.getBigUint64(40, true),
      incarnation: view.getBigUint64(48, true),
      crc: view.getUint32(56, true),
    },
    blockSize: view.getUint32(60, true),
    extentSize: view.getUint32(64, true),
    compatFeatures: view.getUint32(68, true),
    highWaterMark: view.getBigUint64(72, true),
    roCompatFeatures: view.getUint32(80, true),
    incompatFeatures: view.getUint32(84, true),
    lifecycle: view.getUint32(88, true) as LifecycleCode,
    reservedZero: isZeroRange(slot, RESERVED_START, BLOCK_SIZE - 4),
  }
}

export interface SelectedSuperblock {
  readonly activeSlot: 0 | 1
  readonly envelope: SuperblockEnvelope
  readonly fallbackEnvelope: SuperblockEnvelope | undefined
  readonly forcedReadOnly: boolean
  /**
   * Why this build cannot mount the volume, when the only gap is a newer major version or an
   * unknown incompatible feature. The caller reports it as UNSUPPORTED_FORMAT only after the
   * active root's incarnation and checksum verify, so damage there still reads as corruption.
   */
  readonly unsupported: string | undefined
}

/**
 * Select the authoritative superblock slot according to Spec Section 6.1:
 * - Every recognizable (CRC-valid) slot must pass every check a version 1 reader can make except
 *   its major version and incompatible features; a slot that does not is corruption, in either
 *   position, never a reason to report a newer format.
 * - Both recognizable slots must name the same volume; equal-sequence slots must be identical
 *   byte for byte. The highest sequence wins, so a newer unsupported commit is never bypassed.
 */
export function selectSuperblock(
  slot0Bytes: Uint8Array,
  slot1Bytes: Uint8Array,
  expectedUuid?: Uint8Array,
): SelectedSuperblock {
  const s0 = checkedSlot(slot0Bytes)
  const s1 = checkedSlot(slot1Bytes)
  const { activeSlot, chosen, fallback } = chooseNewerSlot(s0, s1, slot0Bytes, slot1Bytes)
  if (expectedUuid && !bytesEqual(chosen.uuid, expectedUuid)) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Superblock UUID does not match workspace")
  }
  return {
    activeSlot,
    envelope: chosen,
    fallbackEnvelope: fallback,
    forcedReadOnly: (chosen.roCompatFeatures & ~SUPPORTED_RO_COMPAT_FEATURES) !== 0,
    unsupported: unsupportedReason(chosen),
  }
}

/** A recognizable slot that passed `slotDefect`, or undefined for a torn one. */
function checkedSlot(bytes: Uint8Array): DecodedSuperblock | undefined {
  const slot = decodeSuperblockSlot(bytes)
  if (!slot) return undefined
  const defect = slotDefect(slot)
  if (defect) throw new CorruptDiskError(VfsErrorCode.CorruptDisk, defect)
  return slot
}

function chooseNewerSlot(
  s0: DecodedSuperblock | undefined,
  s1: DecodedSuperblock | undefined,
  bytes0: Uint8Array,
  bytes1: Uint8Array,
): {
  readonly activeSlot: 0 | 1
  readonly chosen: DecodedSuperblock
  readonly fallback: DecodedSuperblock | undefined
} {
  if (!s0 && !s1) {
    throw new CorruptDiskError(
      VfsErrorCode.CorruptDisk,
      "Both superblock slots are invalid or torn",
    )
  }
  if (s0 && !s1) return { activeSlot: 0, chosen: s0, fallback: undefined }
  if (!s0 && s1) return { activeSlot: 1, chosen: s1, fallback: undefined }
  const a = s0!
  const b = s1!
  // A slot naming another volume must not decide this volume's format, whichever is newer.
  if (!bytesEqual(a.uuid, b.uuid)) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Superblock slots name different volumes")
  }
  if (a.commitSequence === b.commitSequence) {
    if (!bytesEqual(bytes0, bytes1)) {
      throw new CorruptDiskError(
        VfsErrorCode.CorruptDisk,
        "Conflicting equal-sequence superblock slots",
      )
    }
    return { activeSlot: 0, chosen: a, fallback: b }
  }
  if (a.commitSequence > b.commitSequence) return { activeSlot: 0, chosen: a, fallback: b }
  return { activeSlot: 1, chosen: b, fallback: a }
}

/** The newer major version or unknown incompatible features that keep this build out. */
function unsupportedReason(env: SuperblockEnvelope): string | undefined {
  if (env.majorVersion !== FORMAT_MAJOR_V1) {
    return `Unsupported diskfs major version: ${env.majorVersion}`
  }
  if ((env.incompatFeatures & ~SUPPORTED_INCOMPAT_FEATURES) !== 0) {
    return `Unsupported incompatible feature mask: 0x${env.incompatFeatures.toString(16)}`
  }
  return undefined
}

function isKnownLifecycle(lifecycle: number): boolean {
  return (
    lifecycle === LifecycleState.ACTIVE ||
    lifecycle === LifecycleState.DELETING ||
    lifecycle === LifecycleState.DELETED
  )
}

/**
 * Everything a version 1 reader can check in a recognizable slot except its major version and
 * incompatible features (Spec 6.1): the fixed 96-byte header, zero reserved space, identity,
 * sequence, geometry, lifecycle and root reference. Returns why the slot is damaged, if it is.
 */
function slotDefect(env: DecodedSuperblock): string | undefined {
  if (env.headerLength !== SUPERBLOCK_HEADER_LENGTH) {
    return `Superblock header length is ${env.headerLength}, not ${SUPERBLOCK_HEADER_LENGTH}`
  }
  if (!env.reservedZero) return "Superblock reserved space is not zero"
  if (isAllZeroBytes(env.uuid)) return "Superblock UUID cannot be all-zero"
  if (env.majorVersion === 0) return "Superblock major version 0 is reserved"
  if (env.commitSequence > MAX_COMMIT_SEQUENCE) return "Superblock commit sequence is out of range"
  if (env.blockSize !== BLOCK_SIZE || env.extentSize !== EXTENT_SIZE) {
    return `Superblock geometry is block=${env.blockSize}, extent=${env.extentSize}`
  }
  if (!isKnownLifecycle(env.lifecycle)) {
    return `Unassigned superblock lifecycle state: ${String(env.lifecycle)}`
  }
  if (env.highWaterMark > MAX_HIGH_WATER_MARK) {
    return "Superblock highWaterMark exceeds the PBN space"
  }
  return rootReferenceDefect(env)
}

function rootReferenceDefect(env: SuperblockEnvelope): string | undefined {
  const { pbn, incarnation, crc } = env.rootRef
  if (env.lifecycle !== LifecycleState.ACTIVE) {
    if (pbn === 0n && incarnation === 0n && crc === 0) return undefined
    return "Non-ACTIVE superblock must have zero root reference fields"
  }
  if (pbn === NULL_PBN) return "ACTIVE superblock has null root reference"
  if (pbn >> 43n !== 0n) return `ACTIVE superblock root PBN is out of range: ${pbn.toString(16)}`
  if (incarnation === 0n) return "ACTIVE superblock root incarnation is zero"
  if (pbn >= env.highWaterMark) return "ACTIVE superblock rootRef exceeds highWaterMark"
  return undefined
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.byteLength !== 16) throw new VfsErrnoError(Errno.EINVAL, "UUID must be 16 bytes")
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
