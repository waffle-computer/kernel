import type { PendingStage, StageCompletions } from "../kernel/stage-completions.js"
import { RUNTIME_FD_BASE } from "../../core/fd-numbering.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  StageForkResourceKind,
  type StageContextResult,
  type StageExpectedGrant,
  type StageFileAction,
  type StageForkResource,
  type StageForkSlot,
  type StageGuestFdSpec,
  type StagePreopenSpec,
  type StageVfsEntry,
} from "../kernel/process-table.js"
import { forkExitModeFromWire, ForkExitMode } from "../kernel/fork-exit-mode.js"
import { unpackTaskBinding, type TaskBinding } from "../kernel/task-binding.js"
import {
  readImageFrame,
  wordAligned,
  writeImageFrame,
  type ImageRecord,
} from "../kernel/image-record.js"
import type { ContextKey, OpenOptions } from "../types.js"
import { decodeOpenOptions, type AttachedLaneState } from "./dispatcher-state.js"
import {
  AuthorityOpcode,
  decodeContextKey,
  encodeContextKey,
  LANE_PAYLOAD_BYTES,
  MAX_SPAWN_FDS,
  OpenFlagBit,
  openOptionFlags,
  SpawnFdsFlagBit,
  StageContextFlagBit,
  ReplyFlagBit,
  WORD_WAIT_SEQ,
} from "./lane-layout.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { ENDPOINT_RESOURCE, PipeDirection } from "../../core/slot-kind.js"
import { SyntheticKind } from "../../core/synthetic-names.js"
import { syntheticFileCode, syntheticFileFromCode } from "../../core/synthetic-files.js"
import { StageActionKind } from "../kernel/stage-action-kind.js"

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

const StageActionTag = {
  OPEN: 1,
  CLOSE: 2,
  DUP2: 3,
  CHDIR: 4,
  FCHDIR: 5,
  CLOSEFROM: 6,
  GUEST_CLOSE: 7,
  GUEST_DUP2: 8,
  GUEST_CLOSEFROM: 9,
} as const

const StageReplyResourceTag = {
  FILE: 0,
  DIRECTORY: 1,
  SOCKET: 2,
  NULL_DEVICE: 3,
  SYNTHETIC_FILE: 4,
  REOPEN_NON_VFS: 5,
  /** A pipe end whose ring the child holds a reference of its own to. */
  ENDPOINT: 6,
  /** A path-only description (`O_PATH`). */
  PATH: 7,
} as const

const StageForkResourceTag = {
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
} as const

const ForkSlotFlag = {
  CLOEXEC: 1 << 0,
  HAS_PREOPEN: 1 << 1,
  SECONDARY_OR_CURSOR: 1 << 2,
  TTY_VIA_CTTY: 1 << 3,
  TTY_HAS_FLAGS: 1 << 4,
} as const

const FORK_SLOT_FLAGS_ALL =
  ForkSlotFlag.CLOEXEC |
  ForkSlotFlag.HAS_PREOPEN |
  ForkSlotFlag.SECONDARY_OR_CURSOR |
  ForkSlotFlag.TTY_VIA_CTTY |
  ForkSlotFlag.TTY_HAS_FLAGS

/**
 * A `SPAWN_FDS` frame's fds, with their expected incarnations and child targets when carried, and
 * the child's image when the frame opens with one.
 */
function decodeSpawnFds(frame: AuthorityFrame): {
  readonly fds: number[]
  readonly expectedIncarnations?: number[]
  readonly targets?: number[]
  readonly image?: ImageRecord
} {
  const withIncarnations = (frame.flags & SpawnFdsFlagBit.WITH_INCARNATIONS) !== 0
  const withTargets = (frame.flags & SpawnFdsFlagBit.WITH_TARGETS) !== 0
  const stride = 1 + (withIncarnations ? 1 : 0) + (withTargets ? 1 : 0)
  const framed = frame.payload.subarray(0, frame.frameLen)
  const imageFrame =
    (frame.flags & SpawnFdsFlagBit.WITH_IMAGE) !== 0 ? readImageFrame(framed, 0) : undefined
  const wordsAt = imageFrame === undefined ? 0 : wordAligned(imageFrame.offset)
  const count = (frame.frameLen - wordsAt) / (stride * 4)
  if (!Number.isInteger(count) || count < 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Malformed SPAWN_FDS")
  }
  // Checked before anything changes: the reply must fit the payload too.
  if (count > MAX_SPAWN_FDS) throw new VfsErrnoError(Errno.E2BIG, "Too many SPAWN_FDS fds")
  const { payload } = frame
  const words = new Int32Array(payload.buffer, payload.byteOffset + wordsAt, count * stride)
  const column = (offset: number) =>
    Array.from({ length: count }, (_, index) => words[index * stride + offset]!)
  const targetColumn = withIncarnations ? 2 : 1
  return {
    fds: column(0),
    ...(withIncarnations
      ? { expectedIncarnations: column(1).map((incarnation) => incarnation >>> 0) }
      : {}),
    ...(withTargets ? { targets: column(targetColumn) } : {}),
    ...(imageFrame === undefined ? {} : { image: imageFrame.image }),
  }
}

/** A `SPAWN_FDS` frame: the child's image frame, padded to a word, then the fd words. */
export function encodeSpawnFdsFrame(
  image: ImageRecord,
  words: readonly number[],
  out: Uint8Array,
): number {
  const imageEnd = writeImageFrame(image, out, 0)
  const wordsAt = wordAligned(imageEnd)
  const end = wordsAt + words.length * 4
  if (end > out.byteLength) throw new VfsErrnoError(Errno.E2BIG, "SPAWN_FDS frame exceeds payload")
  out.fill(0, imageEnd, wordsAt)
  const view = new DataView(out.buffer, out.byteOffset, end)
  for (let i = 0; i < words.length; i++) view.setInt32(wordsAt + i * 4, words[i]!, true)
  return end
}

/** Requests an authority lane may make, as the kernel's spawn host serves them. */
export type AuthorityRequest =
  | {
      readonly type: "spawnFds"
      readonly sourceContextKey: ContextKey
      readonly childContextKey: ContextKey
      /** The newly spawned process runs for this task, if any. */
      readonly task?: TaskBinding
      readonly fds: readonly number[]
      readonly expectedIncarnations?: readonly number[]
      readonly targets?: readonly number[]
      /** The program the child runs; absent, it keeps the source's. */
      readonly image?: ImageRecord
    }
  | {
      readonly type: "exitProcess"
      readonly contextKey: ContextKey
      readonly retiresChildContextKey?: ContextKey
    }
  | {
      readonly type: "stageContext"
      readonly completions?: StageCompletions
      readonly parentContextKey: ContextKey
      readonly childContextKey: ContextKey
      readonly task?: TaskBinding
      readonly sameTask: boolean
      readonly dropCloexec: boolean
      readonly actions: readonly StageFileAction[]
      readonly preopens: readonly StagePreopenSpec[]
      readonly sourceFds?: readonly number[]
      readonly heldFds?: boolean
      readonly endpointFds?: readonly number[]
      readonly guestFds?: readonly StageGuestFdSpec[]
      readonly hasMachineId?: boolean
      readonly includeCwd?: boolean
      readonly expectedGrants?: readonly StageExpectedGrant[]
      readonly forkSnapshot?: boolean
      /** The program the child runs; absent, it keeps its parent's. */
      readonly image?: ImageRecord
    }
  | {
      readonly type: "fenceContext" | "retireStagedContext"
      readonly contextKey: ContextKey
    }
  | {
      readonly type: "forkEnterChild"
      readonly parentLaneId: number
      readonly childContextKey: ContextKey
      readonly childTaskPid: number
    }
  | {
      readonly type: "forkExitChild"
      readonly parentLaneId: number
      readonly childContextKey: ContextKey
      readonly mode: ForkExitMode
    }

/** Serves an authority lane's request. */
export type AuthorityServer = (request: AuthorityRequest) => Promise<unknown>

/** The fields of a published frame an authority request reads. */
interface AuthorityFrame {
  readonly opcode: number
  readonly flags: number
  readonly arg0: bigint
  readonly arg1: bigint
  readonly arg2: bigint
  readonly frameLen: number
  readonly payload: Uint8Array
}

interface AuthorityFrameResult {
  readonly flags?: number
  readonly res: bigint
  /** Number of reply bytes written into the lane payload buffer. */
  readonly replyBytes: number
}

function encodeOpenFlags(options: OpenOptions, cloexec: boolean, nonBlock: boolean): number {
  let flags = openOptionFlags(options)
  if (cloexec) flags |= OpenFlagBit.CLOEXEC
  if (nonBlock) flags |= OpenFlagBit.NONBLOCK
  return flags
}

function decodeOpenFlags(
  flags: number,
  mode: number,
): {
  readonly options: OpenOptions
  readonly cloexec: boolean
  readonly nonBlock: boolean
} {
  return {
    options: decodeOpenOptions(flags, mode),
    cloexec: (flags & OpenFlagBit.CLOEXEC) !== 0,
    nonBlock: (flags & OpenFlagBit.NONBLOCK) !== 0,
  }
}

class BinaryCursor {
  offset = 0
  readonly view: DataView
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  requireWrite(need: number): void {
    if (this.offset + need > this.bytes.byteLength) {
      throw new VfsErrnoError(Errno.E2BIG, "STAGE_CONTEXT payload exceeds lane buffer")
    }
  }
  requireRead(need: number): void {
    if (this.offset + need > this.bytes.byteLength) {
      throw new VfsErrnoError(Errno.EINVAL, "Malformed STAGE_CONTEXT payload")
    }
  }
  writeU8(v: number): void {
    this.requireWrite(1)
    this.bytes[this.offset++] = v & 0xff
  }
  writeU16(v: number): void {
    this.requireWrite(2)
    this.view.setUint16(this.offset, v, true)
    this.offset += 2
  }
  writeI32(v: number): void {
    this.requireWrite(4)
    this.view.setInt32(this.offset, v, true)
    this.offset += 4
  }
  writeU32(v: number): void {
    this.requireWrite(4)
    this.view.setUint32(this.offset, v >>> 0, true)
    this.offset += 4
  }
  writeU64(v: bigint): void {
    if (v < 0n || v > 0xffff_ffff_ffff_ffffn) {
      throw new VfsErrnoError(Errno.EINVAL, "STAGE_CONTEXT rights out of range")
    }
    this.requireWrite(8)
    this.view.setBigUint64(this.offset, v, true)
    this.offset += 8
  }
  writeString(value: string): void {
    const encoded = utf8Encoder.encode(value)
    if (encoded.byteLength > 0xffff) {
      throw new VfsErrnoError(Errno.ENAMETOOLONG, "STAGE_CONTEXT path exceeds u16 length")
    }
    this.writeU16(encoded.byteLength)
    this.requireWrite(encoded.byteLength)
    this.bytes.set(encoded, this.offset)
    this.offset += encoded.byteLength
  }
  readU8(): number {
    this.requireRead(1)
    return this.bytes[this.offset++]!
  }
  readU16(): number {
    this.requireRead(2)
    const value = this.view.getUint16(this.offset, true)
    this.offset += 2
    return value
  }
  readI32(): number {
    this.requireRead(4)
    const value = this.view.getInt32(this.offset, true)
    this.offset += 4
    return value
  }
  readU32(): number {
    this.requireRead(4)
    const value = this.view.getUint32(this.offset, true)
    this.offset += 4
    return value
  }
  readU64(): bigint {
    this.requireRead(8)
    const value = this.view.getBigUint64(this.offset, true)
    this.offset += 8
    return value
  }
  readString(): string {
    const len = this.readU16()
    this.requireRead(len)
    const slice = this.bytes.subarray(this.offset, this.offset + len)
    this.offset += len
    return utf8Decoder.decode(slice)
  }
}

/**
 * Encode ordered `STAGE_CONTEXT` actions, preopens, exact fd lists, expected grants and endpoint
 * fds into `out`.
 */
export function encodeStageContextPayload(
  actions: readonly StageFileAction[],
  preopens: readonly StagePreopenSpec[],
  out: Uint8Array,
  extra?: {
    readonly sourceFds?: readonly number[]
    readonly guestFds?: readonly StageGuestFdSpec[]
    readonly expectedGrants?: readonly StageExpectedGrant[]
    readonly endpointFds?: readonly number[]
    readonly image?: ImageRecord
  },
): number {
  const sourceFds = extra?.sourceFds
  const guestFds = extra?.guestFds
  const expectedGrants = extra?.expectedGrants
  const endpointFds = extra?.endpointFds
  if (
    actions.length > 0xffff ||
    preopens.length > MAX_SPAWN_FDS ||
    (sourceFds !== undefined && sourceFds.length > 0xffff) ||
    (guestFds !== undefined && guestFds.length > 0xffff) ||
    (expectedGrants !== undefined && expectedGrants.length > 0xffff) ||
    (endpointFds !== undefined && endpointFds.length > 0xffff)
  ) {
    throw new VfsErrnoError(Errno.E2BIG, "Too many STAGE_CONTEXT actions, preopens, fds, or grants")
  }
  const cursor = new BinaryCursor(out)
  cursor.writeU16(actions.length)
  cursor.writeU16(preopens.length)
  for (let i = 0; i < actions.length; i++) {
    writeStageAction(cursor, actions[i]!)
  }
  for (let i = 0; i < preopens.length; i++) {
    const spec = preopens[i]!
    cursor.writeI32(spec.minFd ?? 3)
    const hasRights = spec.rights !== undefined
    cursor.writeU8(hasRights ? 1 : 0)
    if (hasRights) cursor.writeU64(spec.rights)
    cursor.writeString(spec.path)
  }
  if (sourceFds !== undefined) writeFdList(cursor, sourceFds)
  if (guestFds !== undefined) {
    cursor.writeU16(guestFds.length)
    for (let i = 0; i < guestFds.length; i++) {
      const entry = guestFds[i]!
      cursor.writeI32(entry.guestFd)
      cursor.writeU8(entry.flags)
      cursor.writeI32(entry.ref)
      cursor.writeU64(entry.rightsBase)
      cursor.writeU64(entry.rightsInheriting)
    }
  }
  if (expectedGrants && expectedGrants.length > 0) {
    cursor.writeU16(expectedGrants.length)
    for (let i = 0; i < expectedGrants.length; i++) {
      const grant = expectedGrants[i]!
      cursor.writeI32(grant.fd)
      cursor.writeU32(grant.slotIncarnation)
    }
  }
  if (endpointFds !== undefined) writeFdList(cursor, endpointFds)
  if (extra?.image !== undefined) cursor.offset = writeImageFrame(extra.image, out, cursor.offset)
  return cursor.offset
}

function writeFdList(cursor: BinaryCursor, fds: readonly number[]): void {
  cursor.writeU16(fds.length)
  for (let i = 0; i < fds.length; i++) cursor.writeI32(fds[i]!)
}

function readFdList(cursor: BinaryCursor): number[] {
  const count = cursor.readU16()
  const fds: number[] = []
  for (let i = 0; i < count; i++) fds.push(cursor.readI32())
  return fds
}

function writeOptionalI32(cursor: BinaryCursor, value: number | undefined): void {
  const present = value !== undefined
  cursor.writeU8(present ? 1 : 0)
  if (present) cursor.writeI32(value)
}

function readOptionalI32(cursor: BinaryCursor, label: string): number | undefined {
  const present = cursor.readU8()
  if (present > 1) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT ${label} flag ${present}`)
  }
  return present === 1 ? cursor.readI32() : undefined
}

function writeStageAction(cursor: BinaryCursor, action: StageFileAction): void {
  switch (action.kind) {
    case StageActionKind.OPEN: {
      cursor.writeU8(StageActionTag.OPEN)
      cursor.writeI32(action.targetFd)
      cursor.writeU32(encodeOpenFlags(action.options, action.cloexec, action.nonBlock))
      cursor.writeU32(action.options.mode ?? 0o666)
      const hasRights = action.rights !== undefined
      cursor.writeU8(hasRights ? 1 : 0)
      if (hasRights) cursor.writeU64(action.rights)
      const hasWasiRights =
        action.wasiRightsBase !== undefined && action.wasiRightsInheriting !== undefined
      cursor.writeU8(hasWasiRights ? 1 : 0)
      if (hasWasiRights) {
        cursor.writeU64(action.wasiRightsBase)
        cursor.writeU64(action.wasiRightsInheriting)
      }
      writeOptionalI32(cursor, action.rootFd)
      writeOptionalI32(cursor, action.guestFd)
      cursor.writeString(action.path)
      return
    }
    case StageActionKind.CLOSE:
      cursor.writeU8(StageActionTag.CLOSE)
      cursor.writeI32(action.fd)
      return
    case StageActionKind.DUP2:
      cursor.writeU8(StageActionTag.DUP2)
      cursor.writeI32(action.oldFd)
      cursor.writeI32(action.newFd)
      writeOptionalI32(cursor, action.guestFd)
      return
    case StageActionKind.CHDIR:
      cursor.writeU8(StageActionTag.CHDIR)
      writeOptionalI32(cursor, action.rootFd)
      cursor.writeString(action.path)
      return
    case StageActionKind.FCHDIR:
      cursor.writeU8(StageActionTag.FCHDIR)
      cursor.writeI32(action.fd)
      writeOptionalI32(cursor, action.rootFd)
      return
    case StageActionKind.CLOSEFROM:
      cursor.writeU8(StageActionTag.CLOSEFROM)
      cursor.writeI32(action.lowFd)
      return
    case StageActionKind.GUEST_CLOSE:
      cursor.writeU8(StageActionTag.GUEST_CLOSE)
      cursor.writeI32(action.fd)
      return
    case StageActionKind.GUEST_DUP2:
      cursor.writeU8(StageActionTag.GUEST_DUP2)
      cursor.writeI32(action.oldFd)
      cursor.writeI32(action.newFd)
      writeOptionalI32(cursor, action.kernelFd)
      return
    case StageActionKind.GUEST_CLOSE_FROM:
      cursor.writeU8(StageActionTag.GUEST_CLOSEFROM)
      cursor.writeI32(action.lowFd)
      return
  }
}

function readStageAction(cursor: BinaryCursor): StageFileAction {
  const tag = cursor.readU8()
  switch (tag) {
    case StageActionTag.OPEN: {
      const targetFd = cursor.readI32()
      const flags = cursor.readU32()
      const mode = cursor.readU32()
      const hasRights = cursor.readU8()
      if (hasRights > 1) {
        throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT open rights flag ${hasRights}`)
      }
      const rights = hasRights === 1 ? cursor.readU64() : undefined
      const hasWasiRights = cursor.readU8()
      if (hasWasiRights > 1) {
        throw new VfsErrnoError(
          Errno.EINVAL,
          `Invalid STAGE_CONTEXT open WASI rights flag ${hasWasiRights}`,
        )
      }
      const wasiRightsBase = hasWasiRights === 1 ? cursor.readU64() : undefined
      const wasiRightsInheriting = hasWasiRights === 1 ? cursor.readU64() : undefined
      const rootFd = readOptionalI32(cursor, "rootFd")
      const guestFd = readOptionalI32(cursor, "guestFd")
      const path = cursor.readString()
      const decoded = decodeOpenFlags(flags, mode)
      return {
        kind: StageActionKind.OPEN,
        targetFd,
        path,
        options: decoded.options,
        cloexec: decoded.cloexec,
        nonBlock: decoded.nonBlock,
        ...(rights !== undefined ? { rights } : {}),
        ...(wasiRightsBase !== undefined ? { wasiRightsBase } : {}),
        ...(wasiRightsInheriting !== undefined ? { wasiRightsInheriting } : {}),
        ...(rootFd !== undefined ? { rootFd } : {}),
        ...(guestFd !== undefined ? { guestFd } : {}),
      }
    }
    case StageActionTag.CLOSE:
      return { kind: StageActionKind.CLOSE, fd: cursor.readI32() }
    case StageActionTag.DUP2: {
      const oldFd = cursor.readI32()
      const newFd = cursor.readI32()
      const guestFd = readOptionalI32(cursor, "guestFd")
      return {
        kind: StageActionKind.DUP2,
        oldFd,
        newFd,
        ...(guestFd !== undefined ? { guestFd } : {}),
      }
    }
    case StageActionTag.CHDIR: {
      const rootFd = readOptionalI32(cursor, "rootFd")
      const path = cursor.readString()
      return { kind: StageActionKind.CHDIR, path, ...(rootFd !== undefined ? { rootFd } : {}) }
    }
    case StageActionTag.FCHDIR: {
      const fd = cursor.readI32()
      const rootFd = readOptionalI32(cursor, "rootFd")
      return { kind: StageActionKind.FCHDIR, fd, ...(rootFd !== undefined ? { rootFd } : {}) }
    }
    case StageActionTag.CLOSEFROM:
      return { kind: StageActionKind.CLOSEFROM, lowFd: cursor.readI32() }
    case StageActionTag.GUEST_CLOSE:
      return { kind: StageActionKind.GUEST_CLOSE, fd: cursor.readI32() }
    case StageActionTag.GUEST_DUP2: {
      const oldFd = cursor.readI32()
      const newFd = cursor.readI32()
      const kernelFd = readOptionalI32(cursor, "kernelFd")
      return {
        kind: StageActionKind.GUEST_DUP2,
        oldFd,
        newFd,
        ...(kernelFd !== undefined ? { kernelFd } : {}),
      }
    }
    case StageActionTag.GUEST_CLOSEFROM:
      return { kind: StageActionKind.GUEST_CLOSE_FROM, lowFd: cursor.readI32() }
    default:
      throw new VfsErrnoError(Errno.EINVAL, `Unknown STAGE_CONTEXT action tag ${tag}`)
  }
}

/** The `STAGE_CONTEXT` flags that each add a section to the payload. */
const STAGE_PAYLOAD_SECTIONS =
  StageContextFlagBit.SELECTED_FDS |
  StageContextFlagBit.HAS_GUEST_FDS |
  StageContextFlagBit.WITH_EXPECTED_GRANTS |
  StageContextFlagBit.WITH_ENDPOINT_FDS |
  StageContextFlagBit.WITH_IMAGE

function decodeStageContextPayload(
  payload: Uint8Array,
  flags: number,
): {
  readonly actions: StageFileAction[]
  readonly preopens: StagePreopenSpec[]
  readonly sourceFds?: number[]
  readonly guestFds?: StageGuestFdSpec[]
  readonly expectedGrants?: StageExpectedGrant[]
  readonly endpointFds?: number[]
  readonly image?: ImageRecord
} {
  if (payload.byteLength === 0) {
    if ((flags & STAGE_PAYLOAD_SECTIONS) !== 0) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        "Missing STAGE_CONTEXT exact fd, grants, endpoint fd or image payload",
      )
    }
    return { actions: [], preopens: [] }
  }
  if (payload.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.E2BIG, "STAGE_CONTEXT payload exceeds lane buffer")
  }
  const cursor = new BinaryCursor(payload)
  const actionCount = cursor.readU16()
  const preopenCount = cursor.readU16()
  if (preopenCount > MAX_SPAWN_FDS) {
    throw new VfsErrnoError(Errno.E2BIG, "Too many STAGE_CONTEXT preopens")
  }
  const actions: StageFileAction[] = []
  for (let i = 0; i < actionCount; i++) {
    actions.push(readStageAction(cursor))
  }
  const preopens: StagePreopenSpec[] = []
  for (let i = 0; i < preopenCount; i++) {
    const minFd = cursor.readI32()
    const hasRights = cursor.readU8()
    if (hasRights > 1) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `Invalid STAGE_CONTEXT preopen rights flag ${hasRights}`,
      )
    }
    const rights = hasRights === 1 ? cursor.readU64() : undefined
    const path = cursor.readString()
    preopens.push({
      path,
      minFd,
      ...(rights !== undefined ? { rights } : {}),
    })
  }
  const sourceFds =
    (flags & StageContextFlagBit.SELECTED_FDS) !== 0 ? readFdList(cursor) : undefined
  let guestFds: StageGuestFdSpec[] | undefined
  if ((flags & StageContextFlagBit.HAS_GUEST_FDS) !== 0) {
    const count = cursor.readU16()
    guestFds = []
    for (let i = 0; i < count; i++) {
      const guestFd = cursor.readI32()
      const flags = cursor.readU8()
      const ref = cursor.readI32()
      const rightsBase = cursor.readU64()
      const rightsInheriting = cursor.readU64()
      guestFds.push({ guestFd, flags, ref, rightsBase, rightsInheriting })
    }
  }
  let expectedGrants: StageExpectedGrant[] | undefined
  if ((flags & StageContextFlagBit.WITH_EXPECTED_GRANTS) !== 0) {
    const grantCount = cursor.readU16()
    expectedGrants = []
    for (let i = 0; i < grantCount; i++) {
      expectedGrants.push({ fd: cursor.readI32(), slotIncarnation: cursor.readU32() })
    }
  }
  const endpointFds =
    (flags & StageContextFlagBit.WITH_ENDPOINT_FDS) !== 0 ? readFdList(cursor) : undefined
  const imageFrame =
    (flags & StageContextFlagBit.WITH_IMAGE) !== 0
      ? readImageFrame(payload, cursor.offset)
      : undefined
  if (imageFrame !== undefined) cursor.offset = imageFrame.offset
  if (cursor.offset !== payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Trailing bytes in STAGE_CONTEXT payload")
  }
  return {
    actions,
    preopens,
    ...(sourceFds !== undefined ? { sourceFds } : {}),
    ...(guestFds !== undefined ? { guestFds } : {}),
    ...(expectedGrants !== undefined ? { expectedGrants } : {}),
    ...(endpointFds !== undefined ? { endpointFds } : {}),
    ...(imageFrame === undefined ? {} : { image: imageFrame.image }),
  }
}

function writeOptionalWasiRights(
  cursor: BinaryCursor,
  base: bigint | undefined,
  inheriting: bigint | undefined,
): void {
  const present = base !== undefined && inheriting !== undefined
  cursor.writeU8(present ? 1 : 0)
  if (!present) return
  cursor.writeU64(base)
  cursor.writeU64(inheriting)
}

function readOptionalWasiRights(cursor: BinaryCursor): {
  readonly wasiRightsBase?: bigint
  readonly wasiRightsInheriting?: bigint
} {
  const present = cursor.readU8()
  if (present > 1) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT reply WASI rights flag ${present}`)
  }
  if (present === 0) return {}
  return { wasiRightsBase: cursor.readU64(), wasiRightsInheriting: cursor.readU64() }
}

function writeStageVfsEntry(cursor: BinaryCursor, entry: StageVfsEntry): void {
  cursor.writeI32(entry.fd)
  switch (entry.resource) {
    case NodeKinds.FILE:
      cursor.writeU8(StageReplyResourceTag.FILE)
      cursor.writeU64(entry.rights)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case NodeKinds.DIRECTORY:
      cursor.writeU8(StageReplyResourceTag.DIRECTORY)
      cursor.writeU64(entry.rights)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case NodeKinds.PATH:
      cursor.writeU8(StageReplyResourceTag.PATH)
      cursor.writeU64(entry.rights)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case NodeKinds.SOCKET:
      cursor.writeU8(StageReplyResourceTag.SOCKET)
      cursor.writeU64(entry.rights)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case ENDPOINT_RESOURCE:
      cursor.writeU8(StageReplyResourceTag.ENDPOINT)
      cursor.writeU64(entry.rights)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case SyntheticKind.NULL_DEVICE:
      cursor.writeU8(StageReplyResourceTag.NULL_DEVICE)
      cursor.writeU64(entry.rights)
      cursor.writeU32(entry.fdflags)
      cursor.writeU32(entry.virtualGroup)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case SyntheticKind.SYNTHETIC_FILE:
      cursor.writeU8(StageReplyResourceTag.SYNTHETIC_FILE)
      cursor.writeU64(entry.rights)
      cursor.writeU32(entry.fdflags)
      cursor.writeU32(entry.virtualGroup)
      cursor.writeU8(syntheticFileCode(entry.file))
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case "reopen-non-vfs":
      cursor.writeU8(StageReplyResourceTag.REOPEN_NON_VFS)
      cursor.writeU64(entry.rights)
      cursor.writeU32(entry.fdflags)
      cursor.writeI32(entry.sourceIndex)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
  }
}

function readStageVfsEntry(cursor: BinaryCursor): StageVfsEntry {
  const fd = cursor.readI32()
  const tag = cursor.readU8()
  const rights = cursor.readU64()
  switch (tag) {
    case StageReplyResourceTag.FILE:
      return { fd, resource: NodeKinds.FILE, rights, ...readOptionalWasiRights(cursor) }
    case StageReplyResourceTag.DIRECTORY:
      return { fd, resource: NodeKinds.DIRECTORY, rights, ...readOptionalWasiRights(cursor) }
    case StageReplyResourceTag.PATH:
      return { fd, resource: NodeKinds.PATH, rights, ...readOptionalWasiRights(cursor) }
    case StageReplyResourceTag.SOCKET:
      return { fd, resource: NodeKinds.SOCKET, rights, ...readOptionalWasiRights(cursor) }
    case StageReplyResourceTag.ENDPOINT:
      return { fd, resource: ENDPOINT_RESOURCE, rights, ...readOptionalWasiRights(cursor) }
    case StageReplyResourceTag.NULL_DEVICE: {
      const fdflags = cursor.readU32()
      const virtualGroup = cursor.readU32()
      return {
        fd,
        resource: SyntheticKind.NULL_DEVICE,
        rights,
        fdflags,
        virtualGroup,
        ...readOptionalWasiRights(cursor),
      }
    }
    case StageReplyResourceTag.SYNTHETIC_FILE: {
      const fdflags = cursor.readU32()
      const virtualGroup = cursor.readU32()
      const code = cursor.readU8()
      const file = syntheticFileFromCode(code)
      if (file === undefined)
        throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT synthetic file ${code}`)
      return {
        fd,
        resource: SyntheticKind.SYNTHETIC_FILE,
        file,
        rights,
        fdflags,
        virtualGroup,
        ...readOptionalWasiRights(cursor),
      }
    }
    case StageReplyResourceTag.REOPEN_NON_VFS: {
      const fdflags = cursor.readU32()
      const sourceIndex = cursor.readI32()
      return {
        fd,
        resource: "reopen-non-vfs",
        rights,
        fdflags,
        sourceIndex,
        ...readOptionalWasiRights(cursor),
      }
    }
    default:
      throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT reply resource tag ${tag}`)
  }
}

/** Encode `STAGE_CONTEXT` reply (`preopenFds` + final `vfsEntries` + optional `stagedCwd`) into `out`. */
function encodeStageContextReply(
  preopenFds: readonly number[],
  vfsEntries: readonly StageVfsEntry[],
  stagedCwd: string | undefined,
  out: Uint8Array,
): number {
  if (preopenFds.length > MAX_SPAWN_FDS || vfsEntries.length > 0xffff) {
    throw new VfsErrnoError(Errno.E2BIG, "STAGE_CONTEXT reply exceeds wire bounds")
  }
  const cursor = new BinaryCursor(out)
  cursor.writeU16(preopenFds.length)
  cursor.writeU16(vfsEntries.length)
  for (let i = 0; i < preopenFds.length; i++) {
    cursor.writeI32(preopenFds[i]!)
  }
  for (let i = 0; i < vfsEntries.length; i++) {
    writeStageVfsEntry(cursor, vfsEntries[i]!)
  }
  const hasCwd = stagedCwd !== undefined
  cursor.writeU8(hasCwd ? 1 : 0)
  if (hasCwd) cursor.writeString(stagedCwd)
  return cursor.offset
}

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

function forkPartReply(
  stages: StageCompletions,
  key: ContextKey,
  slots: readonly StageForkSlot[],
  start: number,
  out: Uint8Array,
  cwd?: string,
): AuthorityFrameResult {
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
      cursor.offset = before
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

/** Decode the ordinary STAGE_CONTEXT reply. */
export function decodeStageContextReply(payload: Uint8Array): {
  readonly preopenFds: number[]
  readonly vfsEntries: StageVfsEntry[]
  readonly stagedCwd?: string
} {
  if (payload.byteLength === 0) return { preopenFds: [], vfsEntries: [] }
  const cursor = new BinaryCursor(payload)
  const preopenCount = cursor.readU16()
  const vfsCount = cursor.readU16()
  if (preopenCount > MAX_SPAWN_FDS) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid STAGE_CONTEXT reply preopen count")
  }
  const preopenFds: number[] = []
  for (let i = 0; i < preopenCount; i++) {
    preopenFds.push(cursor.readI32())
  }
  const vfsEntries: StageVfsEntry[] = []
  for (let i = 0; i < vfsCount; i++) {
    vfsEntries.push(readStageVfsEntry(cursor))
  }
  const hasCwd = cursor.readU8()
  if (hasCwd > 1) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT reply cwd flag ${hasCwd}`)
  }
  const stagedCwd = hasCwd === 1 ? cursor.readString() : undefined
  if (cursor.offset !== payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Trailing bytes in STAGE_CONTEXT reply")
  }
  return { preopenFds, vfsEntries, ...(stagedCwd === undefined ? {} : { stagedCwd }) }
}

/** Take the ready snapshot in the same synchronous turn that publishes its sequence. */
export async function dispatchAuthorityFrame(
  state: AttachedLaneState,
  frame: AuthorityFrame,
  publish: (res: bigint, bytes: number, flags?: number) => void,
): Promise<void> {
  const { view, authority, stages } = state
  const reply = new Int32Array(view.sab, view.payload.byteOffset)
  const result = await serveAuthorityFrame(authority!, frame, reply, view.payload, stages!)
  if (typeof result !== "function") {
    publish(result.res, result.replyBytes, result.flags)
    return
  }
  const bytes = result()
  const published = (Atomics.load(view.ctrl, WORD_WAIT_SEQ) + 1) | 0
  publish(BigInt(published), bytes)
}

/**
 * Decode and serve one authority-lane frame. Non-authority opcodes are refused with EBADF, and
 * malformed or oversized frames are refused before `serve` runs.
 */
async function serveAuthorityFrame(
  serve: AuthorityServer,
  frame: AuthorityFrame,
  reply: Int32Array,
  replyPayload: Uint8Array,
  stages: StageCompletions,
): Promise<AuthorityFrameResult | (() => number)> {
  switch (frame.opcode) {
    case AuthorityOpcode.EXIT_PROCESS:
      await serve({ type: "exitProcess", contextKey: decodeContextKey(frame.arg0) })
      return { res: 0n, replyBytes: 0 }
    case AuthorityOpcode.SPAWN_FDS: {
      const decoded = decodeSpawnFds(frame)
      const task = unpackTaskBinding(frame.arg2)
      const cloned = (await serve({
        type: "spawnFds",
        sourceContextKey: decodeContextKey(frame.arg0),
        childContextKey: decodeContextKey(frame.arg1),
        ...(task ? { task } : {}),
        ...decoded,
      })) as number[]
      const count = decoded.fds.length
      reply.set(cloned)
      return { res: BigInt(count), replyBytes: count * 4 }
    }
    case AuthorityOpcode.STAGE_CONTEXT:
      return serveStageContextFrame(serve, frame, replyPayload, stages)
    case AuthorityOpcode.STAGED_READY:
      return () => writeReadyStages(stages, replyPayload)
    case AuthorityOpcode.COLLECT_STAGED: {
      const key = decodeContextKey(frame.arg0)
      return stageReply(serve, await stages.collect(key), key, replyPayload)
    }
    case AuthorityOpcode.RETIRE_CONTEXT: {
      if (frame.arg0 !== 0n && frame.arg1 !== 0n)
        throw new VfsErrnoError(Errno.EINVAL, "Ambiguous retirement target")
      if (frame.arg0 !== 0n) {
        await serve({ type: "fenceContext", contextKey: decodeContextKey(frame.arg0) })
        return { res: 0n, replyBytes: 0 }
      }
      const contextKey = decodeContextKey(frame.arg1)
      stages.cancel(contextKey)
      await serve({ type: "retireStagedContext", contextKey })
      return { res: 0n, replyBytes: 0 }
    }
    case AuthorityOpcode.FORK_ENTER_CHILD: {
      const parentLaneId = Number(frame.arg0)
      const childContextKey = decodeContextKey(frame.arg1)
      const result = await serve({
        type: "forkEnterChild",
        parentLaneId,
        childContextKey,
        childTaskPid: Number(frame.arg2),
      })
      if (result !== childContextKey) {
        await serve({
          type: "forkExitChild",
          parentLaneId,
          childContextKey,
          mode: ForkExitMode.EXIT,
        })
        throw new VfsErrnoError(Errno.EIO, "Unexpected fork child key")
      }
      return { res: encodeContextKey(childContextKey), replyBytes: 0 }
    }
    case AuthorityOpcode.FORK_EXIT_CHILD: {
      const modeVal = Number(frame.arg2)
      const mode = forkExitModeFromWire(modeVal)
      if (mode === undefined) {
        throw new VfsErrnoError(Errno.EINVAL, `Invalid FORK_EXIT_CHILD mode ${modeVal}`)
      }
      await serve({
        type: "forkExitChild",
        parentLaneId: Number(frame.arg0),
        childContextKey: decodeContextKey(frame.arg1),
        mode,
      })
      return { res: 0n, replyBytes: 0 }
    }
    case AuthorityOpcode.COLLECT_FORK: {
      const key = decodeContextKey(frame.arg0)
      const { slots, next } = stages.forkPart(key, frame.arg1)
      return forkPartReply(stages, key, slots, next, replyPayload)
    }
    default:
      throw new VfsErrnoError(Errno.EBADF, "An authority lane may only run authority opcodes")
  }
}

async function serveStageContextFrame(
  serve: AuthorityServer,
  frame: AuthorityFrame,
  replyPayload: Uint8Array,
  stages: StageCompletions,
): Promise<AuthorityFrameResult> {
  const childContextKey = decodeContextKey(frame.arg1)
  const sameTask = (frame.flags & StageContextFlagBit.SAME_TASK) !== 0
  const dropCloexec = (frame.flags & StageContextFlagBit.DROP_CLOEXEC) !== 0
  const hasMachineId = (frame.flags & StageContextFlagBit.HAS_MACHINE_ID) !== 0
  const includeCwd = (frame.flags & StageContextFlagBit.INCLUDE_CWD) !== 0
  const heldFds = (frame.flags & StageContextFlagBit.HELD_FDS) !== 0
  const mayPend = (frame.flags & StageContextFlagBit.MAY_PEND) !== 0
  const forkSnapshot = (frame.flags & StageContextFlagBit.FORK_SNAPSHOT) !== 0
  if (mayPend && (sameTask || !dropCloexec || forkSnapshot))
    throw new VfsErrnoError(Errno.EINVAL, "Only a new spawn may wait for a FIFO")
  if (
    forkSnapshot &&
    (sameTask || dropCloexec || heldFds || (frame.flags & STAGE_PAYLOAD_SECTIONS) !== 0)
  )
    throw new VfsErrnoError(Errno.EINVAL, "Invalid fork snapshot STAGE_CONTEXT flags")
  const { actions, preopens, sourceFds, guestFds, expectedGrants, endpointFds, image } =
    decodeStageContextPayload(frame.payload, frame.flags)
  const task = unpackTaskBinding(frame.arg2)
  const staged = await serve({
    type: "stageContext",
    ...(mayPend ? { completions: stages } : {}),
    parentContextKey: decodeContextKey(frame.arg0),
    childContextKey,
    ...(task ? { task } : {}),
    sameTask,
    dropCloexec,
    actions,
    preopens,
    ...(sourceFds !== undefined ? { sourceFds } : {}),
    ...(heldFds ? { heldFds: true } : {}),
    ...(endpointFds !== undefined ? { endpointFds } : {}),
    ...(guestFds !== undefined ? { guestFds } : {}),
    ...(hasMachineId ? { hasMachineId: true } : {}),
    includeCwd,
    ...(expectedGrants !== undefined ? { expectedGrants } : {}),
    ...(forkSnapshot ? { forkSnapshot: true } : {}),
    ...(image === undefined ? {} : { image }),
  })
  return stageReply(
    serve,
    staged,
    childContextKey,
    replyPayload,
    mayPend ? stages : undefined,
    stages,
    forkSnapshot,
  )
}

function isStageResult(
  value: unknown,
  key: ContextKey,
): value is StageContextResult | PendingStage {
  if (
    !value ||
    typeof value !== "object" ||
    !("childContextKey" in value) ||
    value.childContextKey !== key
  )
    return false
  if ("pending" in value) return value.pending === true
  return (
    "preopenFds" in value &&
    Array.isArray(value.preopenFds) &&
    "vfsEntries" in value &&
    Array.isArray(value.vfsEntries) &&
    (!("forkSlots" in value) || Array.isArray(value.forkSlots)) &&
    (!("stagedCwd" in value) || typeof value.stagedCwd === "string")
  )
}

/** Roll back the requested child, never an identity from a malformed reply. */
async function stageReply(
  serve: AuthorityServer,
  staged: unknown,
  contextKey: ContextKey,
  payload: Uint8Array,
  stages?: StageCompletions,
  forkStages?: StageCompletions,
  forkSnapshot?: boolean,
): Promise<AuthorityFrameResult> {
  try {
    if (!isStageResult(staged, contextKey))
      throw new VfsErrnoError(Errno.EIO, "Invalid stage result")
    const res = encodeContextKey(contextKey)
    if ("pending" in staged) {
      if (!stages) throw new VfsErrnoError(Errno.EIO, "Unexpected pending stage")
      return { res, replyBytes: 0, flags: ReplyFlagBit.STAGE_PENDING }
    }
    if (staged.forkSlots !== undefined) {
      if (!forkStages) throw new VfsErrnoError(Errno.EIO, "Unexpected fork snapshot")
      return forkPartReply(forkStages, contextKey, staged.forkSlots, 0, payload, staged.stagedCwd)
    }
    const replyBytes = encodeStageContextReply(
      staged.preopenFds,
      staged.vfsEntries,
      staged.stagedCwd,
      payload,
    )
    return { res, replyBytes }
  } catch (err) {
    stages?.cancel(contextKey)
    try {
      await serve({ type: "retireStagedContext", contextKey })
    } catch (cleanup) {
      // The fork allocation fence joins the failed retirement by key and reports it separately.
      throw forkSnapshot ? err : cleanup
    }
    throw err
  }
}

function writeReadyStages(stages: StageCompletions, payload: Uint8Array): number {
  const cursor = new BinaryCursor(payload)
  for (const key of stages.ready()) {
    if (cursor.offset === payload.byteLength) break
    cursor.writeU64(encodeContextKey(key))
  }
  return cursor.offset
}

export function decodeReadyStages(payload: Uint8Array): ContextKey[] {
  const cursor = new BinaryCursor(payload)
  const keys: ContextKey[] = []
  while (cursor.offset < payload.byteLength) keys.push(decodeContextKey(cursor.readU64()))
  return keys
}
