/** One connection from the page to a server in here, for code that is called back instead of waiting. */
import type { ConnectionSink } from "../../preview/connection.ts"
import { Errno, NetErrno, newAddress, Option, Shut, Socket } from "../core.ts"
import { type Connection, type Outside, SocketError } from "../sockets/outside.ts"

/** One listener. Its number is never used again, so it tells it from another one that has the port later. */
export interface Listener {
  readonly port: number
  readonly number: number
}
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
const UNREAD = "the server does not read what it is sent"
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
 * Whether whoever connects to this port gets this listener. Two can have the same port, and then the first one gets all
 * connections. Without the lock this is only true for the moment.
 */
export const isThere = ({ sockets }: Outside, { port, number }: Listener): boolean =>
  sockets.listeners().find((one) => one.port === port)?.number === number

/**
 * `sink` hears at most once how it ended, by `end` or by `error`. After `close` it hears only of a write that has failed, and
 * after `cancel`, an abort and `release` nothing. As with TCP, bytes for a server that has just closed can be lost without a
 * word.
 */
export class Line {
  private state = State.Open
  private connection: Connection | undefined
  private sending: Promise<void>
  /** So many bytes were written and have found no room yet. */
  private waiting = 0
  /** The sink was told that the server says no more. */
  private isTold = false

  constructor(
    private readonly outside: Outside,
    private readonly listener: Listener,
    private readonly sink: ConnectionSink,
    private readonly signal?: AbortSignal,
  ) {
    const opening = this.open()
    this.sending = opening.then(() => {})
    // Whoever reads hears of it.
    this.sending.catch(() => {})
    opening.then((connection) => this.receive(connection)).catch((error) => this.fail(error))
    if (signal?.aborted) this.cancel()
    else signal?.addEventListener("abort", this.cancel)
  }

  /** Copies the bytes, and sends them after those from before. The receipt comes when they have found room, or are lost. */
  write(bytes: Uint8Array): Promise<void> | undefined {
    if (this.state !== State.Open) return undefined
    if (this.waiting >= MOST_WAITING) {
      this.fail(UNREAD)
      return undefined
    }
    const { length } = bytes
    const owned = new Uint8Array(bytes)
    this.waiting += length
    this.sending = this.sending.then(() => this.connection?.write(owned))
    const settle = (): void => void (this.waiting -= length)
    // The one who reads gets all that the server has still said, and then hears of what was lost.
    return this.sending.then(settle, settle)
  }
  /** Ends it after what was written. The sink gets no more bytes. */
  close(): void {
    if (this.state !== State.Open) return
    this.state = State.Draining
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

  private async open(): Promise<Connection> {
    const { outside, listener } = this
    const { sockets, slot } = outside
    const connection = await outside.socket()
    this.connection = connection
    // It was given up before it had a socket.
    if (this.isClosed()) await outside.close(connection)
    await outside.wait(connection, (file) =>
      isThere(outside, listener)
        ? sockets.connect(slot, file, { ...newAddress(), port: listener.port }, false)
        : -NetErrno.CONNREFUSED,
    )
    return connection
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
  private fail(error: unknown): void {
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
