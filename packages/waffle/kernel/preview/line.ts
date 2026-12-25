/** One connection from the page to a server in here, for code that is called back instead of waiting. */
import type { ConnectionSink } from "../../preview/connection.ts"
import { tell } from "../page/own/callbacks.ts"
import { Errno, NetErrno, Option, Shut, Socket } from "../core.ts"
import { type Connection, type Outside, type Server, SocketError } from "../sockets/outside.ts"

enum State {
  Open,
  /** What was written still goes out. The sink hears only of a write that has failed. */
  Draining,
  Closed,
}
/**
 * With so much waiting for the server, the next write ends the connection. Whoever waits for the receipts never comes near
 * it, and one write may be larger.
 */
const MOST_WAITING = 1 << 20
/** So many bytes a message counts besides its own, because each one that waits needs objects too. */
const MESSAGE_COST = 512
const UNREAD = "the server does not read what it is sent"
/** So many closed connections of one listener may still send. Each has a socket, and the kernel has 1,024 for all programs. */
const MOST_CLOSING = 64
const TOO_MANY = "too many closed connections still send"
const GONE = "no server listens on this port any more"
const MESSAGES: Readonly<Record<number, string>> = {
  [NetErrno.CONNREFUSED]: GONE,
  [NetErrno.CONNRESET]: "the server reset the connection",
  [Errno.PIPE]: "the server has closed the connection",
  [Errno.BADF]: "the runtime has ended",
}
const messageOf = (error: unknown): string =>
  error instanceof SocketError ? (MESSAGES[error.errno] ?? error.message) : String(error)

/**
 * The closed connections of one listener that still send, the oldest first. One too many ends the oldest. Linux ends the one
 * that is closed at that moment (`tcp_max_orphans`), but then connections that a server never reads would keep out all later ones.
 */
export class Closing {
  private readonly lines = new Set<Line>()
  add(line: Line): void {
    this.lines.add(line)
    if (this.lines.size <= MOST_CLOSING) return
    const [oldest] = this.lines
    // Its sink may throw, and that is nothing to the one that closes now.
    tell(() => oldest!.fail(TOO_MANY))
  }
  delete(line: Line): void {
    this.lines.delete(line)
  }
}

/**
 * `sink` hears at most once how it ended, by `end` or by `error`. After `close` it hears only of a write that has failed, and
 * after `cancel`, an abort and `release` nothing. As with TCP, bytes for a server that has just closed can be lost without a
 * word.
 */
export class Line {
  private state = State.Open
  private connection: Connection | undefined
  private sending: Promise<void>
  /** What was written and has found no room yet, in bytes. The connection counts as a message until the server has it. */
  private waiting = MESSAGE_COST
  /** The sink was told that the server says no more. */
  private isTold = false

  constructor(
    private readonly outside: Outside,
    private readonly listener: Server,
    private readonly sink: ConnectionSink,
    private readonly signal?: AbortSignal,
    /** Where it counts after its close. */
    private readonly closing?: Closing,
  ) {
    const opening = this.open()
    this.sending = opening.then(() => void (this.waiting -= MESSAGE_COST))
    // Whoever reads hears of it.
    this.sending.catch(() => {})
    opening.then((connection) => this.receive(connection)).catch((error) => this.fail(error))
    if (signal?.aborted) this.cancel()
    else signal?.addEventListener("abort", this.cancel)
  }

  /** Copies the bytes, and sends them after those from before. The receipt comes when they have found room, or are lost. */
  write(bytes: Uint8Array): Promise<void> {
    if (this.state !== State.Open) return Promise.resolve()
    if (this.waiting >= MOST_WAITING) {
      this.fail(UNREAD)
      return Promise.resolve()
    }
    const cost = bytes.length + MESSAGE_COST
    const owned = new Uint8Array(bytes)
    this.waiting += cost
    this.sending = this.sending.then(() => this.connection?.write(owned))
    const settle = (): void => void (this.waiting -= cost)
    // The one who reads gets all that the server has still said, and then hears of what was lost.
    return this.sending.then(settle, settle)
  }
  /** Ends it after what was written. The sink gets no more bytes. */
  close(): void {
    if (this.state !== State.Open) return
    this.state = State.Draining
    // One that has nothing to send is gone in a moment.
    if (this.waiting > 0) this.closing?.add(this)
    this.sending.then(
      () => this.leave(false),
      (error: unknown) => this.fail(error),
    )
  }
  /** Drops what was not sent. The server hears of a reset. The signal calls it too. */
  readonly cancel = (): void => this.leave(true)
  /** The same without a reset, for one that needs no more because the server has said everything. */
  release(): void {
    this.leave(false)
  }

  private open(): Promise<Connection> {
    return this.outside.dial(this.listener, (connection) => {
      this.connection = connection
      // It was given up before it had a socket.
      if (this.isClosed()) connection.close().catch(() => {})
    })
  }
  /** The next bytes are read when the sink has taken the last ones, so a slow one slows the server. */
  private async receive(connection: Connection): Promise<void> {
    for (;;) {
      const bytes = await connection.read()
      if (this.isClosed()) return
      const isHeard = this.state === State.Open
      if (!bytes) {
        await this.wasReset(connection)
        if (this.state !== State.Open) return
        this.isTold = true
        this.sink.end()
        return
      }
      // A server that can't send may not read what is still on its way to it.
      if (isHeard) await this.sink.data(bytes)
    }
  }
  /** The kernel tells of a reset once. When a write has heard of it, whoever reads finds a plain end, and this throws it. */
  private async wasReset(connection: Connection): Promise<void> {
    const { sockets } = this.outside
    const shut = await this.outside.on(connection, (file) =>
      sockets.get(sockets.socketOf(file), Socket.Shut),
    )
    if ((shut & Shut.READ) === 0) return
    // No write waits any longer.
    const lost = await this.sending.catch((error: unknown) => error)
    if (lost instanceof SocketError && lost.errno === NetErrno.CONNRESET) throw lost
  }
  fail(error: unknown): void {
    if (this.isClosed()) return
    this.leave(true)
    if (!this.isTold) this.sink.error(messageOf(error))
  }
  /** A method, because the state changes while somebody waits. */
  private isClosed(): boolean {
    return this.state === State.Closed
  }
  private leave(isLost: boolean): void {
    if (this.isClosed()) return
    this.state = State.Closed
    this.closing?.delete(this)
    const { connection, outside, signal } = this
    signal?.removeEventListener("abort", this.cancel)
    // Nobody has to hear of it when the runtime has ended first.
    if (connection) void letGo(outside, connection, isLost).catch(() => {})
  }
}
async function letGo(outside: Outside, connection: Connection, isLost: boolean): Promise<void> {
  if (isLost)
    await outside.on(connection, (file) => outside.sockets.setOption(file, Option.RESET, true))
  await connection.close()
}
