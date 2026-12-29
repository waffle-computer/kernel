/** The way to other computers, which the page holds, and the rows of sockets. In the core that this kernel has. */
import { setProcessWord } from "../processes.ts"
import { Socket, SOCKET_BASE } from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import { F, type Kernel, P } from "../core.ts"
import { socketsOf } from "./sockets.ts"

/** The socket `fd` of this process takes all connections to other computers from now on. Answers the number of that way. */
export function openGateway(kernel: Kernel, slot: number, fd: number): number {
  if (kernel.core) return kernel.core.openGateway(slot, fd)
  return socketsOf(kernel).openGateway(kernel.file(slot, fd))
}
/** The same, and this process reaches other computers by it. */
export const reachesOthersBy = (kernel: Kernel, slot: number, fd: number): void =>
  setProcessWord(kernel, slot, P.Gateway, openGateway(kernel, slot, fd))
/** The other computer has answered the connection that the gateway has accepted as `fd`. */
export function settle(kernel: Kernel, slot: number, fd: number, errno: number): number {
  if (kernel.core) return kernel.core.settle(slot, fd, errno)
  return socketsOf(kernel).settle(kernel.file(slot, fd), errno)
}
/** What the row of the socket `fd` has in this word. */
export function socketWord(kernel: Kernel, slot: number, fd: number, word: Socket): number {
  const socket = kernel.fileWord(kernel.file(slot, fd), F.Target)
  return kernel.words[SOCKET_BASE + socket * Socket.WORDS + word]!
}
