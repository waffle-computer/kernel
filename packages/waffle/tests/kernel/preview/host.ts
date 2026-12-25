/**
 * The host of a preview, as a product has one: it gives the page inside an origin of its own, and passes on what comes there
 * to the page that owns the runtime. It knows no port but its own two, and connects to nothing. It takes no request with a
 * body, which this test doesn't need.
 */
import { createServer, type Server, type Socket } from "node:net"
import { PreviewFrame } from "../../../preview/preview-protocol.ts"
import { type FromHost, type FromPage, packed, unpacked } from "./wire.ts"

const LOOPBACK = "127.0.0.1"
/** Under which name the page inside has its origin. Our own page is at the address. */
export const HostName = {
  /** Another site, so they share no cookies either. A product should have it so. */
  OtherSite: "localhost",
  /** Only the port is another one. */
  SameSite: LOOPBACK,
} as const
export type HostName = (typeof HostName)[keyof typeof HostName]
/** So many bytes of one connection may wait in the page. Until it has asked for more, the browser's side is not read. */
export const WINDOW = 1 << 18
const HEAD_END = "\r\n\r\n"
const Status = { BadGateway: 502, Misdirected: 421, Forbidden: 403 } as const
/** Without these a page with `SharedArrayBuffer` may not show it. */
const EMBEDDABLE = [
  "Cross-Origin-Embedder-Policy: require-corp",
  "Cross-Origin-Resource-Policy: cross-origin",
]
type Pairs = [string, string][]
interface Asked {
  readonly method: string
  readonly target: string
  readonly headers: Pairs
}
type Link = Bun.ServerWebSocket<undefined>

export class PreviewHost {
  private readonly token = crypto.randomUUID()
  private readonly exchanges = new Map<number, (message: FromPage) => void>()
  private readonly sockets = new Set<Socket>()
  private readonly control: Bun.Server<undefined>
  private last = 0
  private link: Link | undefined
  /** So many bytes of connections were passed on to the page. */
  passed = 0
  private constructor(
    private readonly server: Server,
    /** The only page that may be connected. */
    private readonly owner: string,
    private readonly name: HostName,
  ) {
    server.on("connection", (socket: Socket) => this.accept(socket))
    this.control = this.listenToOwner()
  }
  static async open(owner: string, name: HostName): Promise<PreviewHost> {
    const server = createServer({ allowHalfOpen: true })
    await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve))
    return new PreviewHost(server, owner, name)
  }
  get origin(): string {
    return `http://${this.authority}`
  }
  private get authority(): string {
    return `${this.name}:${this.port}`
  }
  get port(): number {
    return (this.server.address() as { port: number }).port
  }
  /** Where the owner connects. The page inside must not learn it. */
  get address(): string {
    return `ws://${LOOPBACK}:${this.control.port}/${this.token}`
  }
  /** The same for somebody who has only seen the port. */
  get guessed(): string {
    return `ws://${LOOPBACK}:${this.control.port}/`
  }
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    this.server.close()
    await this.control.stop(true)
  }

  private listenToOwner(): Bun.Server<undefined> {
    return Bun.serve({
      hostname: LOOPBACK,
      port: 0,
      fetch: (request, server) => {
        const isOwner = request.headers.get("origin") === this.owner
        const knows = new URL(request.url).pathname === `/${this.token}`
        if (isOwner && knows && server.upgrade(request)) return undefined
        return new Response("", { status: Status.Forbidden })
      },
      websocket: {
        open: (link) => {
          link.binaryType = "arraybuffer"
          this.link = link
        },
        message: (_, wire) => {
          const [number, message] = unpacked<FromPage>(wire as string | ArrayBuffer)
          this.exchanges.get(number)?.(message)
        },
        close: () => {
          this.link = undefined
          for (const tell of this.exchanges.values())
            tell({ type: PreviewFrame.Error, message: "the owner has gone" })
        },
      },
    })
  }
  private accept(socket: Socket): void {
    this.sockets.add(socket)
    socket.on("close", () => this.sockets.delete(socket))
    socket.on("error", () => socket.destroy())
    let early = Buffer.alloc(0)
    const read = (bytes: Buffer): void => {
      early = Buffer.concat([early, bytes])
      const end = early.indexOf(HEAD_END)
      if (end < 0) return
      socket.off("data", read)
      socket.pause()
      this.pass(socket, askedIn(early.toString("latin1", 0, end)), early.subarray(end + 4))
    }
    socket.on("data", read)
  }
  private pass(socket: Socket, asked: Asked, rest: Buffer): void {
    const hosts = valuesOf(asked, "host")
    // Whoever has another name for this computer gets nothing.
    if (hosts.length !== 1 || hosts[0] !== this.authority) return refuse(socket, Status.Misdirected)
    if (!this.link) return refuse(socket, Status.BadGateway)
    let url: string
    try {
      url = new URL(asked.target, this.origin).href
    } catch {
      return refuse(socket, Status.BadGateway)
    }
    const { method, headers } = asked
    const exchange = ++this.last
    const send = (message: FromHost): void => {
      if (message.type === PreviewFrame.Data) this.passed += message.chunk.length
      this.link?.send(packed(exchange, message))
    }
    const isUpgrade = valuesOf(asked, "upgrade").length > 0
    const over = (): void => void this.exchanges.delete(exchange)
    const tell = isUpgrade ? upgraded : answered
    this.exchanges.set(exchange, tell(socket, send, over))
    socket.on("close", () => {
      if (this.exchanges.delete(exchange)) send({ type: PreviewFrame.End })
    })
    const type = isUpgrade ? "socket" : "http"
    send({ type: "open", open: { type, url, method, headers } })
    if (rest.length > 0) socket.unshift(rest)
    // After an upgrade the page says when it takes bytes.
    if (!isUpgrade) socket.resume()
  }
}

function askedIn(head: string): Asked {
  const [first = "", ...lines] = head.split("\r\n")
  const [method = "", target = ""] = first.split(" ")
  const headers = lines.map((line): [string, string] => {
    const colon = line.indexOf(":")
    return [line.slice(0, colon), line.slice(colon + 1).trim()]
  })
  return { method, target, headers }
}
const valuesOf = ({ headers }: Asked, wanted: string): string[] =>
  headers.filter(([name]) => name.toLowerCase() === wanted).map(([, value]) => value)
const refuse = (socket: Socket, status: number, why = ""): void =>
  void socket.end(
    `HTTP/1.1 ${status} No\r\nContent-Length: ${why.length}\r\nConnection: close\r\n\r\n${why}`,
  )

type Send = (message: FromHost) => void
/** The answer to a request. The next bytes come when the last ones have found room. */
function answered(socket: Socket, send: Send, over: () => void): (message: FromPage) => void {
  let isBegun = false
  return (message) => {
    switch (message.type) {
      case PreviewFrame.Accepted:
      // Only of connections.
      case PreviewFrame.Pull:
        return
      case PreviewFrame.Head: {
        isBegun = true
        const { status, statusText, headers } = message
        const lines = headers.map(([name, value]) => `${name}: ${value}`)
        const all = [`HTTP/1.1 ${status} ${statusText}`].concat(
          lines,
          EMBEDDABLE,
          "Connection: close",
        )
        socket.write(all.join("\r\n") + HEAD_END, "latin1")
        return
      }
      case PreviewFrame.Data:
        socket.write(message.chunk, () => send({ type: PreviewFrame.Pull }))
        return
      case PreviewFrame.End:
        over()
        socket.end()
        return
      case PreviewFrame.Error:
        over()
        if (isBegun) socket.destroy()
        else refuse(socket, Status.BadGateway, message.message)
    }
  }
}
/** What goes both ways after an upgrade. The server's answer to that is among the bytes. */
function upgraded(socket: Socket, send: Send, over: () => void): (message: FromPage) => void {
  let isAccepted = false
  /** The sizes of what the page has not taken yet. */
  const waiting: number[] = []
  let sum = 0
  return (message) => {
    switch (message.type) {
      // Its head is among the bytes.
      case PreviewFrame.Head:
        return
      case PreviewFrame.Accepted:
        isAccepted = true
        socket.on("data", (bytes: Buffer) => {
          sum += bytes.length
          waiting.push(bytes.length)
          if (sum >= WINDOW) socket.pause()
          send({ type: PreviewFrame.Data, chunk: new Uint8Array(bytes) })
        })
        socket.resume()
        return
      case PreviewFrame.Pull:
        sum -= waiting.shift()!
        if (sum < WINDOW) socket.resume()
        return
      case PreviewFrame.Data:
        socket.write(message.chunk)
        return
      case PreviewFrame.End:
        over()
        socket.end()
        return
      case PreviewFrame.Error:
        over()
        if (isAccepted) socket.destroy()
        else refuse(socket, Status.Forbidden, message.message)
    }
  }
}
