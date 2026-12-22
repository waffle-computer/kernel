import { EBADF } from "../../core/control/errno.js"
import {
  FilesystemError,
  InterruptedDownload,
  type FileHandle,
  type ProbeKind,
} from "../../core/filesystem.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { encodePathBytes } from "../../core/path-bytes.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import type { SlotDescription } from "../kernel/ofd.js"
import { decodePathStat } from "../transport/codec.js"
import type { SyncWaitControl, VfsGuestClient } from "../transport/guest-client.js"
import type { TerminalReply } from "../transport/guest-client-encoding.js"
import {
  guestFdAddSealsSync,
  guestFdGetSealsSync,
  guestMemfdCreateSync,
  guestMmapSharedAttachSync,
  guestMmapSharedDetachSync,
} from "../transport/guest-client-shared.js"
import {
  NAMESPACE_EPOCH_DISABLED,
  OpenFlagBit,
  ProbeFlagBit,
  ProbeStatus,
  ReplyFlagBit,
  StatFlagBit,
  VfsOpcode,
} from "../transport/lane-layout.js"
import {
  decodeSlotReply,
  grantOpenFlag,
  grantOpenPayload,
  type OpenGrantRequestWire,
} from "../transport/slot-description.js"
import { encodeProbePayload, posixToWasiErrno } from "./errno-map.js"
import { CachedStatKind, type CachedStatAt } from "./handle-records.js"
import type { LookupCaches } from "./lookup-caches.js"
import {
  encodeRelativeOpenFlags,
  type OpenedFd,
  type RelativeOpenOptions,
} from "./adapter-helpers.js"

function mapAdapterErrno(err: unknown): number {
  if (isVfsErrnoError(err)) return posixToWasiErrno(err.errno)
  throw err
}

export function memfdCreateViaClient(
  client: VfsGuestClient,
  registerOpen: (
    fd: number,
    kind: typeof NodeKinds.FILE,
    links: number,
    incarnation: number,
    description: SlotDescription,
  ) => FileHandle,
  name: Uint8Array,
  flags: number,
  rightsBase: bigint,
): FileHandle | { readonly error: number } {
  try {
    const reply = guestMemfdCreateSync(client, name, flags, rightsBase)
    if (reply.errno !== 0) return { error: posixToWasiErrno(reply.errno) }
    const fd = Number(reply.res)
    const description = decodeSlotReply(fd, reply)
    return registerOpen(fd, NodeKinds.FILE, 1, description.slotIncarnation, description)
  } catch (err) {
    return { error: mapAdapterErrno(err) }
  }
}

export function fdGetSealsViaClient(
  client: VfsGuestClient,
  fd: number | null,
): number | { readonly error: number } {
  if (fd === null) return { error: EBADF }
  try {
    const reply = guestFdGetSealsSync(client, fd)
    if (reply.errno !== 0) return { error: posixToWasiErrno(reply.errno) }
    return Number(reply.res) >>> 0
  } catch (err) {
    return { error: mapAdapterErrno(err) }
  }
}

export function fdAddSealsViaClient(
  client: VfsGuestClient,
  fd: number | null,
  seals: number,
): number {
  if (fd === null) return EBADF
  try {
    const reply = guestFdAddSealsSync(client, fd, seals)
    return reply.errno === 0 ? 0 : posixToWasiErrno(reply.errno)
  } catch (err) {
    return mapAdapterErrno(err)
  }
}

export function mmapSharedAttachViaClient(
  client: VfsGuestClient,
  fd: number | null,
  addr: number,
  length: number,
  offset: bigint,
): number | { readonly error: number } {
  if (fd === null) return { error: EBADF }
  try {
    const reply = guestMmapSharedAttachSync(client, fd, addr, length, offset)
    if (reply.errno !== 0) return { error: posixToWasiErrno(reply.errno) }
    return Number(reply.res) >>> 0
  } catch (err) {
    return { error: mapAdapterErrno(err) }
  }
}

export function mmapSharedDetachViaClient(client: VfsGuestClient, mappingId: number): number {
  try {
    const reply = guestMmapSharedDetachSync(client, mappingId)
    return reply.errno === 0 ? 0 : posixToWasiErrno(reply.errno)
  } catch (err) {
    return mapAdapterErrno(err)
  }
}

export function statAtCachedViaClient(
  client: VfsGuestClient,
  lookups: LookupCaches,
  scope: number | undefined,
  dirFd: number,
  path: string,
  follow: boolean,
  rooted: boolean,
  control?: SyncWaitControl,
): CachedStatAt | number {
  const epoch = lookups.sync()
  const key = `${follow ? 1 : 0}:${rooted ? 1 : 0}:${path}`
  const hit = lookups.hit(lookups.stat, scope, key, epoch)
  if (hit) return hit
  const flags = (follow ? StatFlagBit.FOLLOW : 0) | (rooted ? StatFlagBit.ROOTED : 0)
  let reply
  try {
    reply = client.invokeSync(
      VfsOpcode.STAT_AT,
      flags,
      BigInt(dirFd),
      0n,
      0n,
      encodePathBytes(path),
      control,
    )
  } catch (err) {
    return mapAdapterErrno(err)
  }
  const cacheable = lookups.cacheable(reply)
  if (reply.errno === Errno.ENOENT) {
    const entry: CachedStatAt = {
      kind: CachedStatKind.ENOENT,
      parentExists: (reply.replyFlags & ReplyFlagBit.PARENT_EXISTS) !== 0,
    }
    if (cacheable) lookups.putStat(scope, key, entry, reply.replyEpoch)
    return entry
  }
  if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
  const stat = decodePathStat(reply.payload)
  const entry: CachedStatAt = { kind: CachedStatKind.STAT, stat }
  if (cacheable) lookups.putStat(scope, key, entry, reply.replyEpoch)
  return entry
}

export function probeViaClient(
  client: VfsGuestClient,
  lookups: LookupCaches,
  scope: number | undefined,
  dirFd: number,
  paths: readonly string[],
  kind: ProbeKind,
  rooted: boolean,
  allowAbsolute: boolean,
  hasMachineId: boolean,
  control?: SyncWaitControl,
): number {
  const epoch = lookups.sync()
  const wantedStatus = kind === NodeKinds.DIRECTORY ? ProbeStatus.DIRECTORY : ProbeStatus.FILE
  if (epoch !== NAMESPACE_EPOCH_DISABLED) {
    const cachedHit = lookups.probeHit(scope, paths, wantedStatus, rooted)
    if (cachedHit !== undefined) return cachedHit
  }
  const flags =
    (rooted ? ProbeFlagBit.ROOTED : 0) |
    (allowAbsolute ? ProbeFlagBit.ALLOW_ABSOLUTE : 0) |
    (kind === NodeKinds.DIRECTORY ? ProbeFlagBit.DIRECTORY : 0) |
    (hasMachineId ? ProbeFlagBit.HAS_MACHINE_ID : 0)
  let reply
  try {
    reply = client.invokeSync(
      VfsOpcode.PROBE,
      flags,
      BigInt(dirFd),
      0n,
      0n,
      encodeProbePayload(paths),
      control,
    )
  } catch (err) {
    if (err instanceof VfsErrnoError && err.errno === Errno.EINTR) {
      throw new FilesystemError(posixToWasiErrno(err.errno))
    }
    throw err
  }
  // ELOOP is the whole probe refused, not one path that ends in a loop: "no match" would be wrong.
  if (reply.errno === Errno.EINTR || reply.errno === Errno.ELOOP) {
    throw new FilesystemError(posixToWasiErrno(reply.errno))
  }
  if (reply.errno !== 0) return -1
  if (lookups.cacheable(reply)) {
    lookups.storeProbes(scope, paths, reply.payload, reply.replyEpoch, rooted)
  }
  return Number(reply.res)
}

export function accessAtViaClient(
  client: VfsGuestClient,
  dirFd: number,
  path: string,
  amode: number,
  follow: boolean,
  rooted: boolean,
  control?: SyncWaitControl,
): { readonly errno: number; readonly isDirectory?: boolean } {
  let result
  try {
    result = client.accessAtSync(dirFd, encodePathBytes(path), amode, follow, rooted, control)
  } catch (err) {
    if (err instanceof VfsErrnoError) return { errno: posixToWasiErrno(err.errno) }
    throw err
  }
  if (result.errno !== 0) return { errno: posixToWasiErrno(result.errno) }
  return { errno: 0, isDirectory: result.isDirectory }
}

/** `access` of the inode open descriptor `fd` names: `ACCESS_AT` with `EMPTY_PATH`. */
export function accessInodeViaClient(client: VfsGuestClient, fd: number, amode: number): number {
  const reply = client.invokeSync(
    VfsOpcode.ACCESS_AT,
    StatFlagBit.EMPTY_PATH,
    BigInt(fd),
    BigInt(amode),
    0n,
    new Uint8Array(0),
  )
  return posixToWasiErrno(reply.errno)
}

/** A returned DOWNLOAD reply has already passed the guest's download restart check. */
export function openFailure(reply: TerminalReply): { error: number } {
  if (reply.replyFlags & ReplyFlagBit.DOWNLOAD) return new InterruptedDownload()
  return { error: posixToWasiErrno(reply.errno) }
}

export function openRelativeViaClient(
  client: VfsGuestClient,
  dirFd: number,
  relPath: string,
  options: RelativeOpenOptions,
  grant: OpenGrantRequestWire | undefined,
  defaultControl: SyncWaitControl | undefined,
): OpenedFd {
  const flags = encodeRelativeOpenFlags(options, client.inGrantScope)
  let reply
  try {
    reply = client.invokeSync(
      VfsOpcode.OPENAT,
      flags | grantOpenFlag(grant),
      BigInt(dirFd),
      BigInt(0o600),
      0n,
      grantOpenPayload(grant, encodePathBytes(relPath)),
      options.control ?? defaultControl,
    )
  } catch (err) {
    if (err instanceof VfsErrnoError) throw new FilesystemError(posixToWasiErrno(err.errno))
    throw err
  }
  if (reply.errno !== 0) {
    const failure = openFailure(reply)
    if (failure instanceof InterruptedDownload) throw failure
    throw new FilesystemError(failure.error)
  }
  const fd = Number(reply.res)
  if (grant === undefined && (flags & OpenFlagBit.RUNTIME) === 0) return { fd }
  return { fd, description: decodeSlotReply(fd, reply) }
}
