import { encodeBytePath } from "../bytes.js"
import { VfsErrnoError, type ErrnoCode } from "../errno.js"
import type { BytePath } from "../types.js"
import type { VfsGuestClient } from "./guest-client.js"
import type { TerminalReply } from "./guest-client-encoding.js"
import { VfsOpcode } from "./lane-layout.js"

const EMPTY = new Uint8Array(0)

function packAddrLength(addr: number, length: number): bigint {
  return (BigInt(length >>> 0) << 32n) | BigInt(addr >>> 0)
}

function unwrapReply(reply: TerminalReply): { readonly res: bigint; readonly payload: Uint8Array } {
  if (reply.errno !== 0) {
    throw new VfsErrnoError(reply.errno as ErrnoCode, `VFS error (${reply.errno})`)
  }
  return { res: reply.res, payload: reply.payload }
}

export async function guestMemfdCreate(
  client: VfsGuestClient,
  name: BytePath,
  flags = 0,
  rightsBase = 0n,
): Promise<number> {
  const res = unwrapReply(
    await client.invokeAsync(
      VfsOpcode.MEMFD_CREATE,
      flags >>> 0,
      rightsBase,
      0n,
      0n,
      encodeBytePath(name),
    ),
  )
  return Number(res.res)
}

export async function guestFdGetSeals(client: VfsGuestClient, fd: number): Promise<number> {
  const res = unwrapReply(await client.invokeAsync(VfsOpcode.FD_GET_SEALS, 0, BigInt(fd), 0n, 0n))
  return Number(res.res) >>> 0
}

export async function guestFdAddSeals(
  client: VfsGuestClient,
  fd: number,
  seals: number,
): Promise<void> {
  unwrapReply(
    await client.invokeAsync(VfsOpcode.FD_ADD_SEALS, 0, BigInt(fd), BigInt(seals >>> 0), 0n),
  )
}

export async function guestMmapSharedAttach(
  client: VfsGuestClient,
  fd: number,
  addr: number,
  length: number,
  offset = 0n,
): Promise<number> {
  const res = unwrapReply(
    await client.invokeAsync(
      VfsOpcode.MMAP_SHARED_ATTACH,
      0,
      BigInt(fd >>> 0),
      packAddrLength(addr, length),
      offset,
    ),
  )
  return Number(res.res) >>> 0
}

export async function guestMmapSharedDetach(
  client: VfsGuestClient,
  mappingId: number,
): Promise<void> {
  unwrapReply(
    await client.invokeAsync(VfsOpcode.MMAP_SHARED_DETACH, 0, BigInt(mappingId >>> 0), 0n, 0n),
  )
}

export function guestMemfdCreateSync(
  client: VfsGuestClient,
  name: BytePath,
  flags = 0,
  rightsBase = 0n,
): TerminalReply {
  return client.invokeSync(
    VfsOpcode.MEMFD_CREATE,
    flags >>> 0,
    rightsBase,
    0n,
    0n,
    encodeBytePath(name),
  )
}

export function guestFdGetSealsSync(client: VfsGuestClient, fd: number): TerminalReply {
  return client.invokeSync(VfsOpcode.FD_GET_SEALS, 0, BigInt(fd), 0n, 0n, EMPTY)
}

export function guestFdAddSealsSync(
  client: VfsGuestClient,
  fd: number,
  seals: number,
): TerminalReply {
  return client.invokeSync(VfsOpcode.FD_ADD_SEALS, 0, BigInt(fd), BigInt(seals >>> 0), 0n, EMPTY)
}

export function guestMmapSharedAttachSync(
  client: VfsGuestClient,
  fd: number,
  addr: number,
  length: number,
  offset = 0n,
): TerminalReply {
  return client.invokeSync(
    VfsOpcode.MMAP_SHARED_ATTACH,
    0,
    BigInt(fd >>> 0),
    packAddrLength(addr, length),
    offset,
    EMPTY,
  )
}

export function guestMmapSharedDetachSync(
  client: VfsGuestClient,
  mappingId: number,
): TerminalReply {
  return client.invokeSync(VfsOpcode.MMAP_SHARED_DETACH, 0, BigInt(mappingId >>> 0), 0n, 0n, EMPTY)
}
