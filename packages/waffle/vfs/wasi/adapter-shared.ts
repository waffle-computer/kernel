import { EBADF } from "../../core/control/errno.js"
import type { FileHandle } from "../../core/filesystem.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { encodePathBytes } from "../../core/path-bytes.js"
import { Errno, isVfsErrnoError } from "../errno.js"
import type { SlotDescription } from "../kernel/ofd.js"
import { decodePathStat } from "../transport/codec.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import {
  guestFdAddSealsSync,
  guestFdGetSealsSync,
  guestMemfdCreateSync,
  guestMmapSharedAttachSync,
  guestMmapSharedDetachSync,
} from "../transport/guest-client-shared.js"
import { ReplyFlagBit, StatFlagBit, VfsOpcode } from "../transport/lane-layout.js"
import { decodeSlotReply } from "../transport/slot-description.js"
import { posixToWasiErrno } from "./errno-map.js"
import { CachedStatKind, type CachedStatAt } from "./handle-records.js"
import type { LookupCaches } from "./lookup-caches.js"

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
): CachedStatAt | number {
  const epoch = lookups.sync()
  const key = `${follow ? 1 : 0}:${rooted ? 1 : 0}:${path}`
  const hit = lookups.hit(lookups.stat, scope, key, epoch)
  if (hit) return hit
  const flags = (follow ? StatFlagBit.FOLLOW : 0) | (rooted ? StatFlagBit.ROOTED : 0)
  const reply = client.invokeSync(
    VfsOpcode.STAT_AT,
    flags,
    BigInt(dirFd),
    0n,
    0n,
    encodePathBytes(path),
  )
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
