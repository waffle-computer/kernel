import { RUNTIME_FD_BASE } from "../../core/fd-numbering.js"
import { PipeDirection } from "../../core/slot-kind.js"
import { syntheticFileCode, syntheticFileFromCode } from "../../core/synthetic-files.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  StageForkResourceKind,
  type StageForkResource,
  type StageForkSlot,
} from "../kernel/process-table.js"
import type { StageCompletions } from "../kernel/stage-completions.js"
import type { ContextKey } from "../types.js"
import { BinaryCursor } from "./authority-cursor.js"
import { encodeContextKey, ReplyFlagBit } from "./lane-layout.js"

const StageForkResourceTag = Object.freeze({
  FILE: 0,
  DIRECTORY: 1,
  SOCKET: 2,
  ENDPOINT: 3,
  PIPE: 4,
  TTY: 5,
  NULL_DEVICE: 6,
  SYNTHETIC_FILE: 7,
  HOST_STREAM: 8,
  PATH: 9,
} as const)

const ForkSlotFlag = Object.freeze({
  CLOEXEC: 1 << 0,
  HAS_PREOPEN: 1 << 1,
  SECONDARY_OR_CURSOR: 1 << 2,
  TTY_VIA_CTTY: 1 << 3,
  TTY_HAS_FLAGS: 1 << 4,
} as const)

const FORK_SLOT_FLAGS_ALL =
  ForkSlotFlag.CLOEXEC |
  ForkSlotFlag.HAS_PREOPEN |
  ForkSlotFlag.SECONDARY_OR_CURSOR |
  ForkSlotFlag.TTY_VIA_CTTY |
  ForkSlotFlag.TTY_HAS_FLAGS

function forkSlotFlags(slot: StageForkSlot): number {
  let flags = 0
  if (slot.cloexec) flags |= ForkSlotFlag.CLOEXEC
  if (slot.grant.preopen !== undefined) flags |= ForkSlotFlag.HAS_PREOPEN
  const res = slot.resource
  if (res.kind === StageForkResourceKind.PIPE && res.direction === PipeDirection.WRITE) {
    flags |= ForkSlotFlag.SECONDARY_OR_CURSOR
  } else if (res.kind === StageForkResourceKind.TTY) {
    if (res.role === "slave") flags |= ForkSlotFlag.SECONDARY_OR_CURSOR
    if (res.viaCtty) flags |= ForkSlotFlag.TTY_VIA_CTTY
    if (res.flags !== undefined) flags |= ForkSlotFlag.TTY_HAS_FLAGS
  } else if (res.kind === StageForkResourceKind.SYNTHETIC_FILE && res.cursor !== undefined) {
    flags |= ForkSlotFlag.SECONDARY_OR_CURSOR
  }
  return flags
}

function writeStageForkResource(cursor: BinaryCursor, resource: StageForkResource): void {
  switch (resource.kind) {
    case StageForkResourceKind.FILE:
      cursor.writeU8(StageForkResourceTag.FILE)
      return
    case StageForkResourceKind.DIRECTORY:
      cursor.writeU8(StageForkResourceTag.DIRECTORY)
      return
    case StageForkResourceKind.PATH:
      cursor.writeU8(StageForkResourceTag.PATH)
      return
    case StageForkResourceKind.SOCKET:
      cursor.writeU8(StageForkResourceTag.SOCKET)
      return
    case StageForkResourceKind.ENDPOINT:
      cursor.writeU8(StageForkResourceTag.ENDPOINT)
      return
    case StageForkResourceKind.PIPE:
      cursor.writeU8(StageForkResourceTag.PIPE)
      cursor.writeU32(resource.endpointId)
      return
    case StageForkResourceKind.TTY:
      cursor.writeU8(StageForkResourceTag.TTY)
      cursor.writeU32(resource.endpointId)
      if (resource.flags) {
        cursor.writeI32(resource.flags.installer)
        cursor.writeString(resource.flags.id)
      }
      return
    case StageForkResourceKind.NULL_DEVICE:
      cursor.writeU8(StageForkResourceTag.NULL_DEVICE)
      return
    case StageForkResourceKind.SYNTHETIC_FILE:
      cursor.writeU8(StageForkResourceTag.SYNTHETIC_FILE)
      cursor.writeU8(syntheticFileCode(resource.file))
      if (resource.cursor) {
        cursor.writeI32(resource.cursor.installer)
        cursor.writeString(resource.cursor.id)
      }
      return
    case StageForkResourceKind.HOST_STREAM:
      cursor.writeU8(StageForkResourceTag.HOST_STREAM)
      cursor.writeU32(resource.unit)
      return
  }
}

function readStageForkResource(cursor: BinaryCursor, flags: number): StageForkResource {
  const tag = cursor.readU8()
  switch (tag) {
    case StageForkResourceTag.FILE:
      return { kind: StageForkResourceKind.FILE }
    case StageForkResourceTag.DIRECTORY:
      return { kind: StageForkResourceKind.DIRECTORY }
    case StageForkResourceTag.PATH:
      return { kind: StageForkResourceKind.PATH }
    case StageForkResourceTag.SOCKET:
      return { kind: StageForkResourceKind.SOCKET }
    case StageForkResourceTag.ENDPOINT:
      return { kind: StageForkResourceKind.ENDPOINT }
    case StageForkResourceTag.PIPE:
      return {
        kind: StageForkResourceKind.PIPE,
        endpointId: cursor.readU32(),
        direction:
          (flags & ForkSlotFlag.SECONDARY_OR_CURSOR) !== 0
            ? PipeDirection.WRITE
            : PipeDirection.READ,
      }
    case StageForkResourceTag.TTY: {
      const endpointId = cursor.readU32()
      const ttyFlags =
        (flags & ForkSlotFlag.TTY_HAS_FLAGS) !== 0
          ? { installer: cursor.readI32(), id: cursor.readString() }
          : undefined
      return {
        kind: StageForkResourceKind.TTY,
        endpointId,
        role: (flags & ForkSlotFlag.SECONDARY_OR_CURSOR) !== 0 ? "slave" : "master",
        ...((flags & ForkSlotFlag.TTY_VIA_CTTY) !== 0 ? { viaCtty: true as const } : {}),
        ...(ttyFlags ? { flags: ttyFlags } : {}),
      }
    }
    case StageForkResourceTag.NULL_DEVICE:
      return { kind: StageForkResourceKind.NULL_DEVICE }
    case StageForkResourceTag.SYNTHETIC_FILE: {
      const code = cursor.readU8()
      const file = syntheticFileFromCode(code)
      if (file === undefined) {
        throw new VfsErrnoError(Errno.EINVAL, `Invalid fork snapshot synthetic file ${code}`)
      }
      if ((flags & ForkSlotFlag.SECONDARY_OR_CURSOR) === 0) {
        return { kind: StageForkResourceKind.SYNTHETIC_FILE, file }
      }
      const installer = cursor.readI32()
      const id = cursor.readString()
      return { kind: StageForkResourceKind.SYNTHETIC_FILE, file, cursor: { id, installer } }
    }
    case StageForkResourceTag.HOST_STREAM:
      return { kind: StageForkResourceKind.HOST_STREAM, unit: cursor.readU32() }
    default:
      throw new VfsErrnoError(Errno.EINVAL, `Invalid fork snapshot resource tag ${tag}`)
  }
}

function writeForkSlot(cursor: BinaryCursor, slot: StageForkSlot): void {
  cursor.writeI32(slot.fd)
  cursor.writeU32(slot.slotIncarnation)
  cursor.writeU32(slot.description)
  cursor.writeU8(forkSlotFlags(slot))
  cursor.writeU32(slot.fdflags)
  cursor.writeU64(slot.grant.base)
  cursor.writeU64(slot.grant.inheriting)
  if (slot.grant.preopen !== undefined) cursor.writeString(slot.grant.preopen)
  writeStageForkResource(cursor, slot.resource)
}

export function forkPartReply(
  stages: StageCompletions,
  key: ContextKey,
  slots: readonly StageForkSlot[],
  start: number,
  out: Uint8Array,
  cwd?: string,
): { readonly flags: number; readonly res: bigint; readonly replyBytes: number } {
  if (slots.length > RUNTIME_FD_BASE) throw new VfsErrnoError(Errno.E2BIG)
  const cursor = new BinaryCursor(out)
  cursor.writeU16(start)
  cursor.writeU16(slots.length)
  const countAt = cursor.offset
  cursor.writeU16(0)
  if (start === 0) {
    cursor.writeU8(cwd === undefined ? 0 : 1)
    if (cwd !== undefined) cursor.writeString(cwd)
  }
  let next = start
  while (next < slots.length) {
    const before = cursor.offset
    try {
      writeForkSlot(cursor, slots[next]!)
    } catch (error) {
      if (!(error instanceof VfsErrnoError)) throw error
      if (error.errno !== Errno.E2BIG && error.errno !== Errno.ENAMETOOLONG) throw error
      if (next === start) throw new VfsErrnoError(Errno.E2BIG, "Fork slot exceeds the lane payload")
      // Only the prefix of complete slots is published. Retry this slot on an empty part.
      cursor.seek(before)
      break
    }
    next++
  }
  cursor.view.setUint16(countAt, next - start, true)
  const more = next < slots.length
  if (more) stages.saveFork(key, slots, next)
  else if (start !== 0) stages.discardFork(key)
  return {
    res: encodeContextKey(key),
    replyBytes: cursor.offset,
    flags: ReplyFlagBit.FORK_SNAPSHOT | (more ? ReplyFlagBit.FORK_MORE : 0),
  }
}

function readForkSlot(cursor: BinaryCursor): StageForkSlot {
  const fd = cursor.readI32()
  const slotIncarnation = cursor.readU32()
  const description = cursor.readU32()
  const flags = cursor.readU8()
  if ((flags & ~FORK_SLOT_FLAGS_ALL) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid fork snapshot slot flags ${flags}`)
  }
  const fdflags = cursor.readU32()
  const base = cursor.readU64()
  const inheriting = cursor.readU64()
  const preopen = (flags & ForkSlotFlag.HAS_PREOPEN) !== 0 ? cursor.readString() : undefined
  const resource = readStageForkResource(cursor, flags)
  return {
    fd,
    slotIncarnation,
    description,
    cloexec: (flags & ForkSlotFlag.CLOEXEC) !== 0,
    grant: { base, inheriting, ...(preopen === undefined ? {} : { preopen }) },
    resource,
    fdflags,
  }
}

/** Append to the owner's private copy only. The next request names the first unread ordinal. */
export function decodeForkPart(
  payload: Uint8Array,
  flags: number,
  slots: StageForkSlot[],
  expectedTotal?: number,
): { total: number; stagedCwd?: string } {
  const cursor = new BinaryCursor(payload)
  const start = cursor.readU16()
  const total = cursor.readU16()
  const count = cursor.readU16()
  const more = start + count < total
  if (
    start !== slots.length ||
    total > RUNTIME_FD_BASE ||
    start + count > total ||
    (total !== 0 && !count) ||
    (expectedTotal !== undefined && expectedTotal !== total) ||
    flags !== (ReplyFlagBit.FORK_SNAPSHOT | (more ? ReplyFlagBit.FORK_MORE : 0))
  )
    throw new VfsErrnoError(Errno.EINVAL, "Invalid fork snapshot part")
  let stagedCwd: string | undefined
  if (!start) {
    const hasCwd = cursor.readU8()
    if (hasCwd > 1) throw new VfsErrnoError(Errno.EINVAL, "Invalid fork snapshot cwd flag")
    if (hasCwd) stagedCwd = cursor.readString()
  }
  for (let i = 0; i < count; i++) {
    const slot = readForkSlot(cursor)
    if (
      slot.fd < 0 ||
      slot.fd >= RUNTIME_FD_BASE ||
      (slots.length && slots[slots.length - 1]!.fd >= slot.fd) ||
      !slot.slotIncarnation ||
      !slot.description ||
      slot.description > total
    )
      throw new VfsErrnoError(Errno.EINVAL, "Invalid fork snapshot slot")
    slots.push(slot)
  }
  if (cursor.offset !== payload.byteLength)
    throw new VfsErrnoError(Errno.EINVAL, "Trailing bytes in fork snapshot part")
  return { total, stagedCwd }
}
