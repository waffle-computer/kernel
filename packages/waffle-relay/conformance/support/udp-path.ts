// A loopback UDP path in front of a server's WebTransport port. A row can lose what the server
// sends, as a network does, and so choose what reaches the client after which event.
import { createSocket, type Socket } from "node:dgram"
import { once } from "node:events"
import { onTeardown } from "./rows.ts"

const LOOPBACK = "127.0.0.1"

export interface UdpPath {
  /** The URL clients dial instead of the server's own port. */
  readonly url: string
  /** The server's WebTransport port, once it is known. */
  to(port: number): void
  /** Loses every datagram from the server until the returned function is called. */
  loseFromServer(): () => void
}

export async function udpPath(): Promise<UdpPath> {
  const front = createSocket("udp4")
  // One socket for each client port, so the server sees each client as a peer of its own.
  const clients = new Map<number, Socket>()
  let server = 0
  let losing = false
  const connect = (port: number): Socket => {
    const back = createSocket("udp4")
    back.on("error", () => {})
    back.on("message", (reply) => {
      if (!losing) front.send(reply, port, LOOPBACK)
    })
    clients.set(port, back)
    return back
  }
  front.on("message", (bytes, { port }) => {
    const back = clients.get(port) ?? connect(port)
    back.send(bytes, server, LOOPBACK)
  })
  front.bind(0, LOOPBACK)
  await once(front, "listening")
  onTeardown(async () => {
    for (const back of clients.values()) back.close()
    front.close()
  })
  return {
    url: `https://${LOOPBACK}:${front.address().port}/v1/tcp/wt`,
    to: (port) => {
      server = port
    },
    loseFromServer() {
      losing = true
      return () => {
        losing = false
      }
    },
  }
}
