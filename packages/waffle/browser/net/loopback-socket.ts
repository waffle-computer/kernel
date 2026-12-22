// Connected loopback byte streams: queued bytes, receive credit, half-close and reset.
import { rethrowStackExhaustion } from "../../proc/intrinsics/core.js"
import { AGAIN } from "./protocol.js"
import { runAll } from "./run-all.js"
import { TCP_NO_BUFFERS, TCP_PIPE, TCP_RESET } from "./tcp-status.js"

/** Bytes one end may have outstanding: delivered to its reader and not consumed yet. */
const STREAM_WINDOW = 1 << 20
/** Bytes one `data` call delivers at most, and what one queued buffer holds. */
const CHUNK_BYTES = 1 << 16

export interface SocketSink {
  readonly unixEndpoint?: import("./endpoints.js").KernelSocketEndpoint
  /** The sink owns `bytes`; nothing else writes them. */
  data(bytes: Uint8Array): void
  end(): void
  writable?(): void
  /**
   * The peer closed its socket, after the bytes it sent were delivered. Unlike the `end()` a
   * write half-close also gives, nothing written back can be read any more. A peer that `reset`
   * its end, by closing with received bytes unread or lingering zero seconds, delivers no `end()`:
   * as with Linux's RST, the reset takes the FIN's place.
   */
  peerClosed?(reset: boolean): void
}

/**
 * The sink of a socket whose listener is still taking its end. It keeps what arrives until the
 * connect succeeds, so an attempt that fails leaves nothing on the socket that made it.
 */
export class EarlySink implements SocketSink {
  private readonly events: ((sink: SocketSink) => void)[] = []

  constructor(readonly unixEndpoint: SocketSink["unixEndpoint"]) {}

  data(bytes: Uint8Array): void {
    this.events.push((sink) => sink.data(bytes))
  }

  end(): void {
    this.events.push((sink) => sink.end())
  }

  writable(): void {
    this.events.push((sink) => sink.writable?.())
  }

  peerClosed(reset: boolean): void {
    this.events.push((sink) => sink.peerClosed?.(reset))
  }

  /** Give `sink` what came early, in order, and then `socket` itself. */
  handTo(sink: SocketSink, socket: LoopbackSocket): void {
    runAll("Delivering what a listener sent early failed", this.deliveries(sink, socket))
  }

  /** Also takes what arrives while the events before it are delivered. */
  private *deliveries(sink: SocketSink, socket: LoopbackSocket): Generator<() => void> {
    for (const event of this.events) yield () => event(sink)
    yield () => socket.receive(sink)
  }
}

/**
 * Makes the buffers queued bytes are held in; throws when the page has no memory for one. Part of the
 * engine, not a callback: it must not call back into the network.
 */
export type AllocateBytes = (length: number) => Uint8Array<ArrayBuffer>

/** A buffer of `length` bytes, or undefined when the page has no memory for it. */
export function tryAllocate(
  allocate: AllocateBytes,
  length: number,
): Uint8Array<ArrayBuffer> | undefined {
  try {
    return allocate(length)
  } catch (error) {
    rethrowStackExhaustion(error)
    return undefined
  }
}

/**
 * The engine's own view of a caller's bytes, with each field read once. Nothing below an entry point
 * touches the caller's object, whose fields and methods may be its own code.
 */
export function ownBytes({ buffer, byteOffset, byteLength }: Uint8Array): Uint8Array {
  // A view of a detached buffer has no bytes, and cannot be viewed again.
  if (byteLength === 0) return new Uint8Array(0)
  return new Uint8Array(buffer, byteOffset, byteLength)
}

/** Bytes written before the reader attached its sink. Small writes share one buffer. */
class PendingBytes {
  private readonly chunks: Uint8Array<ArrayBuffer>[] = []
  /** Bytes used in the last chunk; every earlier chunk is trimmed to what it holds. */
  private tail = 0
  length = 0

  constructor(private readonly allocate: AllocateBytes) {}

  /** Queue a copy of `bytes`, at most `CHUNK_BYTES`; false when there is no memory. */
  push(bytes: Uint8Array): boolean {
    const last = this.chunks.at(-1)
    if (last && last.byteLength - this.tail >= bytes.byteLength) {
      last.set(bytes, this.tail)
      this.tail += bytes.byteLength
      this.length += bytes.byteLength
      return true
    }
    const chunk = tryAllocate(this.allocate, last ? CHUNK_BYTES : bytes.byteLength)
    if (!chunk) return false
    chunk.set(bytes)
    if (last) this.chunks[this.chunks.length - 1] = last.subarray(0, this.tail)
    this.chunks.push(chunk)
    this.tail = bytes.byteLength
    this.length += bytes.byteLength
    return true
  }

  shift(): Uint8Array<ArrayBuffer> | undefined {
    const chunk = this.chunks.shift()
    if (!chunk) return undefined
    const whole = this.chunks.length > 0 || chunk.byteLength === this.tail
    const taken = whole ? chunk : chunk.subarray(0, this.tail)
    this.length -= taken.byteLength
    return taken
  }

  clear(): void {
    this.chunks.length = 0
    this.length = 0
  }
}

/** One end of a connected pair. */
export class LoopbackSocket {
  private peer!: LoopbackSocket
  private sink: SocketSink | null = null
  private closed = false
  private writeEnded = false
  private ended = false
  /** The peer closed with a reset, which takes the place of this end's `end()`. */
  private resetByPeer = false
  private readonly pending: PendingBytes
  /** Bytes sent to this end and not consumed yet, queued ones included. */
  private inFlight = 0
  private readonly writers = new Set<() => void>()

  private constructor(
    private readonly release: (socket: LoopbackSocket) => void,
    allocate: AllocateBytes,
  ) {
    this.pending = new PendingBytes(allocate)
  }

  /** A connected pair; each end calls `release` once as it closes. */
  static pair(
    release: (socket: LoopbackSocket) => void,
    allocate: AllocateBytes,
  ): readonly [client: LoopbackSocket, server: LoopbackSocket] {
    const client = new LoopbackSocket(release, allocate)
    const server = new LoopbackSocket(release, allocate)
    client.peer = server
    server.peer = client
    return [client, server]
  }

  receive(sink: SocketSink): void {
    this.sink = sink
    this.drain()
  }

  private drain(): void {
    for (;;) {
      if (this.closed || !this.sink) return
      const bytes = this.pending.shift()
      if (!bytes) break
      this.sink.data(bytes)
    }
    if (this.ended || this.resetByPeer || !this.peer.writeEnded) return
    this.ended = true
    this.sink.end()
  }

  /** The first nonempty send after a clean TCP close succeeds and draws a reset.
   * A half-closed peer still accepts data. Unix streams use write() directly. */
  writeTcp(bytes: Uint8Array): number {
    const own = ownBytes(bytes)
    if (this.closed || !this.peer.closed || !own.length) return this.writeOwn(own)
    if (this.resetByPeer) return this.ended ? TCP_PIPE : TCP_RESET
    this.resetByPeer = true
    this.closedByPeer(true)
    return own.length
  }

  /**
   * Copies what the peer has credit for; returns that count, `AGAIN`, or why nothing was sent.
   * With credit but no memory for a copy it stops at the bytes already sent, or returns
   * `TCP_NO_BUFFERS`. Waiting instead would hang: nothing tells a page that memory came free.
   */
  write(bytes: Uint8Array): number {
    return this.writeOwn(ownBytes(bytes))
  }

  private writeOwn(bytes: Uint8Array): number {
    let count = 0
    if (this.closed) return TCP_PIPE
    while (count < bytes.length) {
      const sent = this.send(bytes.subarray(count, count + CHUNK_BYTES))
      if (sent < 0) return count || sent
      count += sent
      this.peer.drain()
    }
    return count
  }

  private send(bytes: Uint8Array): number {
    const { peer } = this
    if (this.writeEnded || peer.closed) return TCP_PIPE
    const credit = Math.min(bytes.length, STREAM_WINDOW - peer.inFlight)
    if (credit === 0) return AGAIN
    const accepted = credit === bytes.length ? bytes : bytes.subarray(0, credit)
    if (!peer.pending.push(accepted)) return TCP_NO_BUFFERS
    peer.inFlight += credit
    return credit
  }

  /**
   * The reader is done with `bytes`. Only this returns credit to the peer. The count can come from
   * another Worker, so one that the reader cannot have returns nothing.
   */
  consumed(bytes: number): void {
    if (this.closed || !this.delivered(bytes)) return
    const full = this.inFlight === STREAM_WINDOW
    this.inFlight -= bytes
    if (!full || this.inFlight === STREAM_WINDOW) return
    this.peer.wakeWriters()
    this.peer.sink?.writable?.()
  }

  /** Whether `bytes` counts bytes the reader was given and has not consumed. */
  private delivered(bytes: number): boolean {
    const unread = this.inFlight - this.pending.length
    return Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= unread
  }

  writableNow(): boolean {
    return !this.closed && (this.peer.closed || this.peer.inFlight < STREAM_WINDOW)
  }

  writable(): Promise<void> {
    if (this.closed || this.writableNow()) return Promise.resolve()
    return new Promise((resolve) => this.writers.add(resolve))
  }

  private wakeWriters(): void {
    for (const resolve of this.writers) resolve()
    this.writers.clear()
  }

  /** Unix SHUT_RD closes only the direction sending to this socket. */
  shutdownRead(): void {
    this.peer.shutdown()
  }

  shutdown(): void {
    if (this.closed) return
    this.writeEnded = true
    this.peer.drain()
  }

  /**
   * Closes this end. `reset` resets the peer in place of ending it, as when the owner holds
   * received bytes it never read.
   */
  close(reset = false): void {
    if (this.closed) return
    this.closed = true
    this.writeEnded = true
    this.pending.clear()
    this.release(this)
    if (reset) this.peer.resetByPeer = true
    runAll("Closing a loopback socket failed", [
      () => this.peer.drain(),
      () => {
        this.sink = null
        this.wakeWriters()
        this.peer.wakeWriters()
      },
      () => this.peer.closedByPeer(reset),
    ])
  }

  private closedByPeer(reset: boolean): void {
    if (!this.closed) this.sink?.peerClosed?.(reset)
  }
}
