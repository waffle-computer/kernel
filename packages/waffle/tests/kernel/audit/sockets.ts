/** Inspect a socket by row even when no program has a descriptor for it. */
import { F } from "../../../kernel/tables/layout.ts"
import type { Tables as Readers } from "../../../kernel/tables/readers.ts"
import { MAX_SOCKETS, Socket } from "../../../kernel/tables/rows.ts"
import { SocketState } from "../../../kernel/tables/sockets.ts"
import { SOCKET_BASE } from "../core/row-layout.ts"

type Tables = Pick<Readers, "words">

export const socketField = ({ words }: Tables, row: number, field: Socket): number =>
  Atomics.load(words, SOCKET_BASE + row * Socket.WORDS + field)

/** Preserve table order and distinct listeners that share a port. */
export function listenersOf(kernel: Tables): { port: number; number: number }[] {
  const found = []
  for (let row = 0; row < MAX_SOCKETS; row++) {
    if (socketField(kernel, row, Socket.State) !== SocketState.LISTENING) continue
    const port = socketField(kernel, row, Socket.Port)
    if (port !== 0) found.push({ port, number: socketField(kernel, row, Socket.Inode) })
  }
  return found
}

/** What the row of the socket `fd` has in this word. */
export function socketWord(kernel: Readers, slot: number, fd: number, word: Socket): number {
  const socket = kernel.fileWord(kernel.file(slot, fd), F.Target)
  return socketField(kernel, socket, word)
}
