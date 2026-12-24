/** What the calls for sockets cost, for `costs.ts`. */
import { Domain, SocketType } from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import type { Made, Turns } from "./caller.ts"
import type { Program } from "./costs.ts"
import { inet, SOCKET_IMPORTS, type SocketName } from "./socket-steps.ts"
import "./sockets.ts"

const NAMES = [
  "accept4",
  "bind",
  "connect",
  "listen",
  "recv",
  "recvfrom",
  "send",
  "sendto",
  "socket",
  "socketpair",
] as const satisfies readonly SocketName[]
export type Name = (typeof NAMES)[number]
export const WANTED = NAMES.map((name) => [SOCKET_IMPORTS[name][0], name] as const)

const KIB = 1024
const PORT = 5000
const [MESSAGE, DATAGRAM] = [1, 100]
export function socketCosts(program: Program): Readonly<Record<string, Turns>> {
  const [count, flags, made] = [program.room(4), program.room(4), program.room(8)]
  const close = (at: number): Made => program.call("fd_close", { word: at })
  const socket = (type: SocketType, at: number): Made =>
    program.call("socket", Domain.INET4, type, 0, at)
  const pair = (at: number): Made =>
    program.call("socketpair", Domain.UNIX, SocketType.STREAM, 0, at)
  const kept = (make: (at: number) => Made): number => {
    const at = program.room(8)
    program.once(make(at))
    return at
  }
  const address = inet(PORT)
  const here = [program.room(address.length), address.length] as const
  new Uint8Array(program.memory.buffer).set(address, here[0])

  const ends = kept(pair)
  const [one, other] = [program.word(ends), program.word(ends + 4)]
  const [listener, from, to] = [SocketType.STREAM, SocketType.DGRAM, SocketType.DGRAM].map((type) =>
    program.word(kept((at) => socket(type, at))),
  ) as [number, number, number]
  program.once(
    program.call("bind", listener, ...here),
    program.call("listen", listener, 1),
    program.call("bind", to, ...here),
  )
  const throughPair = (bytes: number): Turns => {
    const piece = program.piece(bytes)
    return {
      calls: [
        program.call("fd_write", one, piece, 1, count),
        program.call("fd_read", other, piece, 1, count),
      ],
    }
  }
  const bytes = program.room(DATAGRAM)
  return {
    "pair, 1 byte there and back": throughPair(1),
    "pair, 64 KiB there and back": throughPair(64 * KIB),
    "pair, 1 byte with send and recv": {
      calls: [
        program.call("send", one, bytes, MESSAGE, 0, count),
        program.call("recv", other, bytes, MESSAGE, 0, count),
      ],
    },
    "datagram, 100 bytes": {
      calls: [
        program.call("sendto", from, bytes, DATAGRAM, 0, ...here, count),
        program.call("recvfrom", to, bytes, DATAGRAM, 0, 0, 0, count, flags),
      ],
    },
    "socketpair and close": { calls: [pair(made), close(made), close(made + 4)] },
    "connect, accept and close": {
      calls: [
        socket(SocketType.STREAM, made),
        program.call("connect", { word: made }, ...here),
        program.call("accept4", listener, 0, 0, 0, made + 4),
        close(made),
        close(made + 4),
      ],
    },
  }
}
