import type { VfsGuestClient } from "./guest-client.js"
import type { TerminalReply } from "./guest-client-encoding.js"
import { VfsOpcode } from "./lane-layout.js"

const EMPTY = new Uint8Array(0)

export function guestSemAttachSync(client: VfsGuestClient, fd: number): TerminalReply {
  return client.invokeSync(VfsOpcode.SEM_ATTACH, 0, BigInt(fd >>> 0), 0n, 0n, EMPTY)
}

export function guestSemDetachSync(client: VfsGuestClient, id: number): TerminalReply {
  return client.invokeSync(VfsOpcode.SEM_DETACH, 0, BigInt(id >>> 0), 0n, 0n, EMPTY)
}

export function guestSemTakeSync(
  client: VfsGuestClient,
  id: number,
  watchToken: number,
): TerminalReply {
  const token = BigInt(watchToken >>> 0)
  return client.invokeSync(VfsOpcode.SEM_TAKE, 0, BigInt(id >>> 0), token, 0n, EMPTY)
}

export function guestSemPostSync(client: VfsGuestClient, id: number): TerminalReply {
  return client.invokeSync(VfsOpcode.SEM_POST, 0, BigInt(id >>> 0), 0n, 0n, EMPTY)
}

export function guestSemValueSync(client: VfsGuestClient, id: number): TerminalReply {
  return client.invokeSync(VfsOpcode.SEM_VALUE, 0, BigInt(id >>> 0), 0n, 0n, EMPTY)
}
