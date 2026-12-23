// Connected loopback byte streams: queued bytes, receive credit, half-close and reset.
import { rethrowStackExhaustion } from "../../proc/intrinsics/core.js"
import { AGAIN } from "./protocol.js"
import { Failures } from "./run-all.js"
import { TCP_NO_BUFFERS, TCP_PIPE, TCP_RESET } from "./tcp-status.js"

/** Bytes one end may have outstanding: delivered to its reader and not consumed yet. */
const STREAM_WINDOW = 1 << 20
/** Bytes one `data` call delivers at most, and what one queued buffer holds. */
const CHUNK_BYTES = 1 << 16

/**
 * What reads one end. Calls to `data`, `end` and `peerClosed` never overlap: what arrives while one
 * runs is delivered after it returns. Two readers that answer each other from inside `data` for ever
 * therefore loop for ever, as any other endless loop in the page's code. A guest cannot cause that,
 * because its writes reach the page as messages.
 */
export interface SocketSink {
  /** The sink owns `bytes`; nothing else writes them. */
  data(bytes: Uint8Array): void
  end(): void
  writable?(): void
  /**
   * The peer closed its socket, after the bytes it sent were delivered. Unlike the `end()` a
   * write half-close also gives, nothing written back can be read any more. A peer that `reset`
   * its end, by closing with received bytes unread or lingering zero seconds, delivers no `end()`
   * unless it shut down its writes first: as with Linux's RST, the reset takes the FIN's place. After a close without one, a write that
   * draws a reset calls this again.
   */
  peerClosed?(reset: boolean): void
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

/** Tells a reader how its stream ends. */
type Ending = (sink: SocketSink) => void
const END: Ending = (sink) => sink.end()
const PEER_CLOSED: Ending = (sink) => sink.peerClosed?.(false)
const PEER_RESET: Ending = (sink) => sink.peerClosed?.(true)

/** One end of a connected pair. */
export class LoopbackSocket {
  private peer!: LoopbackSocket
  private sink: SocketSink | null = null
  private closed = false
  /** This end sent a FIN: it shut down its writes, or closed without a reset. */
  private finSent = false
  /** `drain` is running, perhaps further up the stack. */
  private delivering = false
  private ended = false
  /** The peer reset this end, by closing or in answer to a write after its close. */
  private reset = false
  /** What the sink's last `peerClosed` said; undefined before it. */
  private toldReset: boolean | undefined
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

  /** Attach the reader, which first gets whatever arrived before it, the peer's close included. */
  receive(sink: SocketSink): void {
    if (this.closed) return
    this.sink = sink
    this.drain()
  }

  /**
   * Tell the reader everything it has not heard. Nothing else calls its `data`, `end` or
   * `peerClosed`, and this never runs inside itself: the outer call goes on with what a callback
   * changed. A callback that throws does not stop it.
   */
  private drain(): void {
    if (this.delivering) return
    this.delivering = true
    let failures: Failures | undefined
    try {
      failures = this.deliver()
    } finally {
      this.delivering = false
    }
    failures?.rethrow("Delivering to a loopback socket's reader failed")
  }

  private deliver(): Failures | undefined {
    let failures: Failures | undefined
    while (this.sink) {
      const { sink } = this
      const news = this.next()
      if (!news) break
      try {
        if (typeof news === "function") news(sink)
        else sink.data(news)
      } catch (error) {
        failures ??= new Failures()
        failures.add(error)
      }
    }
    return failures
  }

  /** Take what the reader hears next: bytes in order, then their end, then the peer's close. */
  private next(): Uint8Array | Ending | undefined {
    const { peer } = this
    const bytes = this.pending.shift()
    if (bytes) return bytes
    if (peer.finSent && !this.ended) {
      this.ended = true
      return END
    }
    if (!peer.closed || this.toldReset === this.reset) return undefined
    this.toldReset = this.reset
    return this.reset ? PEER_RESET : PEER_CLOSED
  }

  /**
   * The first nonempty send after a clean TCP close succeeds and draws a reset; a send after a reset
   * fails, even while the reader has yet to hear of it. A half-closed peer still accepts data. Unix
   * streams use write() directly.
   */
  writeTcp(bytes: Uint8Array): number {
    const own = ownBytes(bytes)
    const { peer } = this
    if (this.closed || this.finSent || !peer.closed || !own.length) return this.writeOwn(own)
    if (this.reset) return peer.finSent ? TCP_PIPE : TCP_RESET
    this.reset = true
    this.drain()
    return own.length
  }

  /** Why TCP sends fail since the peer's reset, until the reader hears of that reset; 0 otherwise. */
  unheardReset(): number {
    if (!this.reset || this.toldReset) return 0
    return this.peer.finSent ? TCP_PIPE : TCP_RESET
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
    if (this.closed || this.finSent || peer.closed) return TCP_PIPE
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
    // Not from `drain`: room to write has no place in the order of the bytes the peer reads.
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
    this.finSent = true
    this.peer.drain()
  }

  /**
   * Closes this end. `reset` resets the peer in place of ending it, as when the owner holds
   * received bytes it never read. Bytes that no reader was given yet are such bytes too.
   */
  close(reset = false): void {
    if (this.closed) return
    const resets = reset || this.pending.length > 0
    this.closed = true
    this.pending.clear()
    this.release(this)
    if (resets) this.peer.reset = true
    else this.finSent = true
    this.sink = null
    this.wakeWriters()
    this.peer.wakeWriters()
    this.peer.drain()
  }
}
