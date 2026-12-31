/** The way to other computers, which the page holds, and the rows of sockets. In the core that this kernel has. */
import { socketField, socketWord } from "../audit/sockets.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { P } from "../../../kernel/tables/layout.ts"
import { Socket } from "../../../kernel/tables/rows.ts"
import { SocketState } from "../../../kernel/tables/sockets.ts"
import { comparisonKernel, setProcessWord } from "../processes.ts"
import { socketsOf } from "./sockets.ts"

export { socketWord }

/** The socket `fd` of this process takes all connections to other computers from now on. Answers the number of that way. */
export function openGateway(kernel: Scheduler, slot: number, fd: number): number {
  const number = kernel.core
    ? kernel.core.openGateway(slot, fd)
    : socketsOf(comparisonKernel(kernel)).openGateway(kernel.file(slot, fd))
  if (!Number.isInteger(number) || number === 0) throw new Error(`invalid gateway: ${number}`)
  if (number < 0) return number
  const isOpen = socketWord(kernel, slot, fd, Socket.State) === SocketState.LISTENING
  if (!isOpen || socketWord(kernel, slot, fd, Socket.Inode) !== number)
    throw new Error(`descriptor ${fd} is not gateway ${number}`)
  return number
}
/** The same, and this process reaches other computers by it. */
export function reachesOthersBy(kernel: Scheduler, slot: number, fd: number): void {
  const number = openGateway(kernel, slot, fd)
  if (number < 0) throw new Error(`no gateway: ${number}`)
  setProcessWord(kernel, slot, P.Gateway, number)
}
/** The other computer has answered the connection that the gateway has accepted as `fd`. */
export function settle(kernel: Scheduler, slot: number, fd: number, errno: number): number {
  const client = socketWord(kernel, slot, fd, Socket.Peer) - 1
  const answer = kernel.core
    ? kernel.core.settle(slot, fd, errno)
    : socketsOf(comparisonKernel(kernel)).settle(kernel.file(slot, fd), errno)
  if (!Number.isInteger(answer) || answer > 0) throw new Error(`invalid answer: ${answer}`)
  if (answer < 0) return answer
  const isConnected = socketField(kernel, client, Socket.State) === SocketState.CONNECTED
  if (isConnected !== (errno === 0)) throw new Error("the client has not heard of the answer")
  return 0
}
