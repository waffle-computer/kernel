/**
 * A slow network in front of a server on this machine. Every byte passes through one relay, so all engines and all systems
 * get the same line: one round trip to connect, half of one for each direction, and one download rate for all connections
 * together. TCP's slow start and lost packets are not in it.
 */
import { connect, createServer, type Server, type Socket } from "node:net"

export interface Line {
  readonly name: string
  readonly rttMs: number
  readonly megabits: number
}
/** WebPageTest's LTE, and Lighthouse's slow 4G. */
export const LINES: Readonly<Record<string, Line>> = {
  lte: { name: "lte", rttMs: 70, megabits: 12 },
  slow: { name: "slow", rttMs: 150, megabits: 1.6 },
}
const BITS = 8
const PIECE = 16_384
const QUIET_MS = 500
const listening = (server: Server): Promise<number> => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)))

export class Shaper {
  private freeAt = 0
  bytes = 0
  private readonly servers: Server[] = []
  constructor(private readonly line: Line) {}

  /** Send what `from` says to `to`, each piece not before its time. Pieces never overtake each other. */
  private relay(from: Socket, to: Socket, delay: (length: number) => number): void {
    const send = (work: () => void, at: number): void => void setTimeout(work, Math.max(0, at - performance.now()))
    let last = 0
    from.on("data", (data: Buffer) => {
      for (let at = 0; at < data.length; at += PIECE) {
        const piece = data.subarray(at, at + PIECE)
        last = Math.max(last, delay(piece.length))
        send(() => to.writable && to.write(piece), last)
      }
    })
    from.on("end", () => send(() => to.end(), last))
    from.on("error", () => to.destroy())
    from.on("close", () => send(() => to.destroy(), last + this.line.rttMs))
  }
  private join(near: Socket, far: Socket): void {
    const { rttMs, megabits } = this.line
    const opened = performance.now()
    near.setNoDelay(true)
    far.setNoDelay(true)
    // The browser believes that it is connected already, so the round trip of that is put before its first bytes.
    this.relay(near, far, () => Math.max(opened + rttMs, performance.now()) + rttMs / 2)
    this.relay(far, near, (length) => {
      this.bytes += length
      this.freeAt = Math.max(this.freeAt, performance.now()) + (length * BITS) / (megabits * 1000)
      return this.freeAt + rttMs / 2
    })
  }
  /** A door to `port` on this machine. Answers its own port. */
  front(port: number): Promise<number> {
    return this.listen(createServer((near) => this.join(near, connect(port, "127.0.0.1"))))
  }
  /** An HTTP proxy for hosts elsewhere. What the real network needs comes on top. */
  proxy(): Promise<number> {
    return this.listen(createServer((near) => {
      near.once("data", (head) => {
        const [, host, port] = /^CONNECT ([^:]+):(\d+)/.exec(head.toString("latin1")) ?? []
        if (!host) return near.destroy()
        near.pause()
        const far = connect(Number(port), host, () => {
          this.join(near, far)
          near.write("HTTP/1.1 200 OK\r\n\r\n")
          near.resume()
        })
        far.on("error", () => near.destroy())
      })
      near.on("error", () => {})
    }))
  }
  private listen(server: Server): Promise<number> {
    this.servers.push(server)
    return listening(server)
  }
  /** What an earlier page still had coming would hold up the next one. Resolves when the line has been empty for a moment. */
  async quiet(limitMs = 30_000): Promise<void> {
    const end = performance.now() + limitMs
    let before = -1
    while (performance.now() < end && (this.freeAt > performance.now() || before !== this.bytes)) {
      before = this.bytes
      await new Promise((resolve) => setTimeout(resolve, QUIET_MS))
    }
  }
  stop(): void {
    for (const server of this.servers) server.close()
  }
}
