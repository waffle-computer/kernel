/** The way to other computers, which the page holds, and the rows of sockets. In the core that this kernel has. */
export { socketWord } from "../audit/sockets.ts"
import type { Kernel } from "../core.ts"
import { P } from "../../../kernel/tables/layout.ts"
import { setProcessWord } from "../processes.ts"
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
