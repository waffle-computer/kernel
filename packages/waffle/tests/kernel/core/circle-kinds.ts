/** Which circles of Unix sockets are in the tables: each of these keeps its sockets open until somebody looks for it. */
import { Kind } from "../../../kernel/tables/kinds.ts"
import { F, FILE_BASE } from "../../../kernel/tables/layout.ts"
import { PASSED_FILE_BASE } from "../../../kernel/tables/regions.ts"
import { MAX_SOCKETS, PassedFile, Socket, SOCKET_BASE } from "../../../kernel/tables/rows.ts"
import { Domain, SocketState } from "../../../kernel/tables/sockets.ts"

export const Circle = {
  OWN_QUEUE: "a socket in its own queue",
  RING: "a ring of several sockets in each other's queues",
  LISTENER: "a listener that is held through a connection that it hasn't accepted",
} as const
export type Circle = (typeof Circle)[keyof typeof Circle]

const socketWord = (words: Int32Array, socket: number, field: Socket): number =>
  words[SOCKET_BASE + socket * Socket.WORDS + field]!

/** The Unix sockets in the queue of this one. */
function queued(words: Int32Array, socket: number): readonly number[] {
  const found: number[] = []
  let id = socketWord(words, socket, Socket.FirstPassed)
  while (id !== 0) {
    const passed = PASSED_FILE_BASE + (id - 1) * PassedFile.WORDS
    const file = FILE_BASE + (words[passed + PassedFile.File]! - 1) * F.WORDS
    const target = words[file + F.Target]!
    const isUnix =
      words[file + F.Kind] === Kind.SOCKET &&
      socketWord(words, target, Socket.Domain) === Domain.UNIX
    if (isUnix) found.push(target)
    id = words[passed + PassedFile.Next]!
  }
  return found
}
/** The connections that this listener hasn't accepted. */
function waiting(words: Int32Array, socket: number): readonly number[] {
  if (socketWord(words, socket, Socket.State) !== SocketState.LISTENING) return []
  const found: number[] = []
  let name = socketWord(words, socket, Socket.First)
  while (name !== 0) {
    found.push(name - 1)
    name = socketWord(words, name - 1, Socket.Next)
  }
  return found
}
/** Whatever is open as long as this one is, which has the socket itself only when it is in a circle. */
function heldBy(holds: readonly (readonly number[])[], socket: number): ReadonlySet<number> {
  const found = new Set(holds[socket])
  // What is added meanwhile has its turn too.
  for (const other of found) for (const held of holds[other]!) found.add(held)
  return found
}

/** On a quiet system whose check has found nothing wrong. */
export function circlesIn(words: Int32Array): ReadonlySet<Circle> {
  const sockets = Array.from({ length: MAX_SOCKETS }, (_, socket) => socket)
  const isOpen = (socket: number): boolean =>
    socketWord(words, socket, Socket.State) !== SocketState.FREE
  const queues = sockets.map((socket) => (isOpen(socket) ? queued(words, socket) : []))
  const holds = queues.map((queue, socket) =>
    isOpen(socket) ? queue.concat(waiting(words, socket)) : queue,
  )
  const byQueues = queues.map((_, socket) => heldBy(queues, socket))
  const all = holds.map((_, socket) => heldBy(holds, socket))
  const found = new Set<Circle>()
  for (const socket of sockets) {
    if (!all[socket]!.has(socket)) continue
    if (queues[socket]!.includes(socket)) found.add(Circle.OWN_QUEUE)
    // A listener and the connection that waits for it hold each other too, but not by queues alone.
    const isRing = Array.from(byQueues[socket]!).some(
      (other) => other !== socket && byQueues[other]!.has(socket),
    )
    if (isRing) found.add(Circle.RING)
    if (waiting(words, socket).some((child) => all[child]!.has(socket))) found.add(Circle.LISTENER)
  }
  return found
}
