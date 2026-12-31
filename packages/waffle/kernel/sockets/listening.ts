/** The servers in here that have a port, for a page that shows them. It never takes the lock, because a page may ask at any time. */
import { IpFamily } from "../../browser/net/net-constants.ts"
import { Domain, Option, SocketState } from "../tables/sockets.ts"
import { MAX_SOCKETS, SOCKET_BASE, Socket } from "../tables/rows.ts"

/** Observing a listener never needs the operations that change it. */
export interface SocketRows {
  get(socket: number, field: Socket): number
}

export function socketRows(words: Int32Array): SocketRows {
  return { get: (socket, field) => words[SOCKET_BASE + socket * Socket.WORDS + field]! }
}

export interface Listening {
  readonly port: number
  /** No other listener ever has the same, also when it has the port later. */
  readonly number: number
  readonly family: IpFamily
  readonly address: string
}
const OWN: Readonly<Record<IpFamily, string>> = { [IpFamily.V4]: "127.0.0.1", [IpFamily.V6]: "::1" }
const ANY: Readonly<Record<IpFamily, string>> = { [IpFamily.V4]: "0.0.0.0", [IpFamily.V6]: "::" }

/** In the order in which they began to listen. What changes during the look can be missing. */
export function listeningIn(sockets: SocketRows): Listening[] {
  const all: Listening[] = []
  for (let socket = 0; socket < MAX_SOCKETS; socket++) {
    const one = listeningAt(sockets, socket)
    if (one) all.push(one)
  }
  all.sort((one, other) => one.number - other.number)
  return all
}
function listeningAt(sockets: SocketRows, socket: number): Listening | undefined {
  const isListening = (): boolean =>
    (sockets.get(socket, Socket.State) as SocketState) === SocketState.LISTENING
  if (!isListening()) return undefined
  // First, so that all that is read between the two looks at it belongs to this one.
  const number = sockets.get(socket, Socket.Inode)
  const domain: Domain = sockets.get(socket, Socket.Domain)
  const port = sockets.get(socket, Socket.Port)
  // One of the family Unix has a file and no port, and neither has one for connections to other computers.
  if (domain === Domain.UNIX || port === 0) return undefined
  const options = sockets.get(socket, Socket.Options)
  // Of the family that reaches it. A socket for IPv6 at an address like `::ffff:127.0.0.1` hears only IPv4.
  const family = (options & Option.HEARS_IPV6) !== 0 ? IpFamily.V6 : IpFamily.V4
  const isAny = (options & Option.ANY) !== 0
  // Its row can have gone to another socket meanwhile.
  if (!isListening() || sockets.get(socket, Socket.Inode) !== number) return undefined
  return { port, number, family, address: (isAny ? ANY : OWN)[family] }
}
