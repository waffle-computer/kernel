// Generated sequences of what both ends of a loopback stream can do, some from inside a reader's
// callbacks and some of those throwing, checked against a small model of what Linux would do.
import { expect, test } from "bun:test"
import { ECONNRESET } from "../core/control/errno.js"
import {
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetShutdownHow,
  NetType,
  type KernelSocketEndpoint,
} from "../browser/net/endpoints.js"
import { LoopbackSocket, type SocketSink } from "../browser/net/loopback-socket.js"
import { NetNamespace } from "../browser/net/namespace.js"
import { SocketCallResult } from "../browser/net/net-constants.js"
import { AGAIN } from "../browser/net/protocol.js"
import { KEPT_FAILURES } from "../browser/net/run-all.js"
import { TCP_PIPE, TCP_RESET } from "../browser/net/tcp-status.js"

const SEQUENCES = 4000
const STEPS = 30
const NESTED_STEPS = 60
const WINDOW = 1 << 20
const LARGE = 1 << 16
const PERIOD = 251
/** What writes are cut from, each at its own place, so lost or reordered bytes show. */
const PATTERN = Uint8Array.from({ length: LARGE + PERIOD }, (_, at) => at % PERIOD)

/** The mulberry32 generator: `random(n)` is a whole number below `n`. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

interface Write {
  taken: number
  /** What the stream has not taken yet. */
  left: Uint8Array
}

/** What the model knows of one end. "Sent" and "given" count the bytes that travel to it. */
class End {
  sent = 0
  given = 0
  consumed = 0
  attached = false
  closed = false
  /** It sent a FIN. */
  fin = false
  /** Its peer reset it. */
  reset = false
  /** What its reader has been told. */
  heardEnd = false
  heardClose: boolean | undefined
  reading = false
  /** Its outermost write that found too little room for all of its bytes. */
  partial: Write | undefined
  /** The bytes that travel to it, in the order the stream took them. */
  readonly coming: Uint8Array[] = []

  constructor(
    readonly name: string,
    readonly socket: LoopbackSocket,
  ) {}

  get inFlight(): number {
    return this.sent - this.consumed
  }
}

class Sequence {
  readonly log: string[] = []
  /** What went wrong first. A callback records it here, because what it throws is delivered too. */
  problem: string | undefined
  private readonly ends: readonly [End, End]
  private readonly random: (below: number) => number
  private readonly large: boolean
  private nested = 0
  private throws = 0
  private wakes = 0

  constructor(
    seed: number,
    private readonly tcp: boolean,
  ) {
    this.random = randomFrom(seed)
    // Every fourth sequence starts with a window that is full or nearly so.
    this.large = seed % 4 === 0
    const [client, server] = LoopbackSocket.pair(
      () => {},
      (length) => new Uint8Array(length),
    )
    this.ends = [new End("client", client), new End("server", server)]
  }

  run(): void {
    const filled = this.large ? WINDOW / LARGE : 0
    for (let count = 0; count < filled; count++) this.write(this.ends[0])
    for (let step = 0; step < STEPS && !this.problem; step++) {
      const before = this.throws
      let thrown = 0
      try {
        this.step()
      } catch (error) {
        thrown = this.count(error)
      }
      this.check(thrown > 0 === this.throws > before, "an error was lost or made up")
      for (const end of this.ends) this.settled(end)
    }
  }

  private check(ok: boolean, problem: string): void {
    if (!ok) this.problem ??= problem
  }

  /** How many errors `error` holds. Each must be a callback's own. */
  private count(error: unknown): number {
    if (!(error instanceof AggregateError)) {
      this.check((error as Error).message === "callback", `threw ${String(error)}`)
      return 1
    }
    this.check(error.errors.length <= KEPT_FAILURES, "kept too many errors")
    return error.errors.reduce((sum: number, one) => sum + this.count(one), 0)
  }

  private other(end: End): End {
    return end === this.ends[0] ? this.ends[1] : this.ends[0]
  }

  /** Between steps an attached reader has been told everything there is to tell. */
  private settled(end: End): void {
    const { name } = end
    const peer = this.other(end)
    const writable = !end.closed && (peer.closed || peer.inFlight < WINDOW)
    this.check(end.socket.writableNow() === writable, `${name} has the wrong room to write`)
    this.check(end.inFlight >= 0 && end.inFlight <= WINDOW, `${name}'s credit is out of range`)
    this.check(this.wakes === 0, "a writer was woken wrongly")
    if (!end.attached || end.closed) return
    this.check(end.given === end.sent, `${name} was not given every byte`)
    this.check(end.heardEnd === peer.fin, `${name} was told wrongly of the end`)
    const close = peer.closed ? end.reset : undefined
    this.check(end.heardClose === close, `${name} was told wrongly of the close`)
  }

  private step(): void {
    const end = this.ends[this.random(2)]!
    const kind = this.random(16)
    if (kind < 7) this.write(end)
    else if (kind < 10) this.consume(end)
    else if (kind < 13) this.attach(end)
    else if (kind === 13) this.shutdown(end)
    else if (this.random(this.large ? 6 : 2) === 0) this.close(end, kind === 14)
  }

  private write(end: End): void {
    const length = this.large ? LARGE - this.random(3) : this.random(4)
    this.log.push(`${end.name} writes ${length}`)
    const peer = this.other(end)
    const start = peer.sent % PERIOD
    const bytes = PATTERN.subarray(start, start + length)
    const write: Write = { taken: 0, left: bytes }
    const refused = this.refusal(end, length)
    if (refused === undefined) this.take(end, write)
    const outer = end.partial
    if (write.taken > 0 && write.left.length > 0) end.partial ??= write
    try {
      const { socket } = end
      const written = this.tcp ? socket.writeTcp(bytes) : socket.write(bytes)
      const expected = refused ?? (write.taken || AGAIN)
      this.check(written === expected, `the write gave ${written}, not ${expected}`)
      const stopped = refused !== undefined || this.room(end) === 0 || write.left.length === 0
      this.check(stopped, "the write stopped with room left")
    } finally {
      end.partial = outer
    }
  }

  /** How many bytes the stream has room for from `end`. */
  private room(end: End): number {
    const peer = this.other(end)
    return end.closed || end.fin || peer.closed ? 0 : WINDOW - peer.inFlight
  }

  /** The stream takes what it has room for. A write goes on when its reader makes room during it. */
  private take(end: End, write: Write): void {
    const peer = this.other(end)
    const bytes = write.left.subarray(0, this.room(end))
    if (bytes.length === 0) return
    peer.coming.push(bytes)
    peer.sent += bytes.length
    write.taken += bytes.length
    write.left = write.left.subarray(bytes.length)
  }

  /** Whether `bytes` are the next ones that travel to `end`. */
  private arrives(end: End, bytes: Uint8Array): boolean {
    let left = bytes
    while (left.length > 0) {
      const [next] = end.coming
      if (!next) return false
      const count = Math.min(next.length, left.length)
      if (Buffer.compare(next.subarray(0, count), left.subarray(0, count)) !== 0) return false
      if (count === next.length) end.coming.shift()
      else end.coming[0] = next.subarray(count)
      left = left.subarray(count)
    }
    return true
  }

  /** What a write returns that no byte of it is taken from; the connection's state alone decides. */
  private refusal(end: End, length: number): number | undefined {
    const peer = this.other(end)
    if (end.closed) return TCP_PIPE
    if (length === 0) return 0
    // An endpoint reports a pending reset before it writes, so here the shutdown comes first.
    if (end.fin) return TCP_PIPE
    return peer.closed ? this.sendingLate(end, peer, length) : undefined
  }

  private sendingLate(end: End, peer: End, length: number): number {
    if (!this.tcp) return TCP_PIPE
    if (end.reset) return peer.fin ? TCP_PIPE : TCP_RESET
    end.reset = true
    return length
  }

  private consume(end: End): void {
    const unread = end.given - end.consumed
    const bytes = [unread, unread + 1, -1, this.random(unread + 1)][this.random(4)]!
    this.log.push(`${end.name} consumes ${bytes} of ${unread}`)
    const peer = this.other(end)
    if (!end.closed && bytes >= 0 && bytes <= unread) {
      const wakes = end.inFlight === WINDOW && bytes > 0
      if (wakes && peer.attached && !peer.closed) this.wakes++
      end.consumed += bytes
    }
    end.socket.consumed(bytes)
  }

  private attach(end: End): void {
    if (end.attached) return
    this.log.push(`${end.name} attaches`)
    end.attached = !end.closed
    end.socket.receive(this.reader(end))
  }

  private shutdown(end: End): void {
    // Unix SHUT_RD ends the other direction.
    const read = !this.tcp && this.random(3) === 0
    this.log.push(`${end.name} shuts down ${read ? "reads" : "writes"}`)
    const sender = read ? this.other(end) : end
    if (!sender.closed) sender.fin = true
    if (read) end.socket.shutdownRead()
    else end.socket.shutdown()
  }

  private close(end: End, reset: boolean): void {
    this.log.push(`${end.name} ${reset ? "resets" : "closes"}`)
    if (!end.closed) {
      end.closed = true
      if (reset || end.given < end.sent) this.other(end).reset = true
      else end.fin = true
    }
    end.socket.close(reset)
  }

  private reader(end: End): SocketSink {
    const { name } = end
    const peer = this.other(end)
    const early = () => end.given < end.sent || end.heardClose !== undefined
    return {
      data: (bytes) => {
        this.check(!end.heardEnd && end.heardClose === undefined, `${name} got bytes after the end`)
        end.given += bytes.length
        if (end.given > end.sent && peer.partial) this.take(peer, peer.partial)
        this.check(this.arrives(end, bytes), `${name} got the wrong bytes`)
        this.callback(end, "data")
      },
      end: () => {
        this.check(peer.fin && !end.heardEnd && !early(), `${name} was told of an end out of turn`)
        end.heardEnd = true
        this.callback(end, "end")
      },
      writable: () => {
        this.wakes--
        this.check(!end.closed, `${name} was woken after it closed`)
        this.react("writable")
      },
      peerClosed: (reset) => {
        const inTurn = end.given === end.sent && end.heardEnd === peer.fin && peer.closed
        this.check(inTurn, `${name} was told of a close out of turn`)
        this.check(reset === end.reset && reset !== end.heardClose, `${name} got the wrong close`)
        end.heardClose = reset
        this.callback(end, reset ? "reset" : "closed")
      },
    }
  }

  /** A reader's own code. No other call to the same reader may run inside it. */
  private callback(end: End, event: string): void {
    this.check(!end.closed, `${end.name} heard ${event} after it closed`)
    this.check(!end.reading, `${end.name} was called inside its own callback`)
    end.reading = true
    try {
      this.react(`${end.name}'s ${event}`)
    } finally {
      end.reading = false
    }
  }

  private react(event: string): void {
    this.log.push(`(${event}`)
    for (let more = this.random(3); more > 0 && this.nested < NESTED_STEPS; more--) {
      this.nested++
      this.step()
    }
    const throwing = this.random(5) === 0
    this.log.push(throwing ? "throws)" : ")")
    if (!throwing) return
    this.throws++
    throw new Error("callback")
  }
}

test.each([
  ["TCP", true],
  ["Unix", false],
] as const)("a %s stream keeps to its model through generated sequences", (_name, tcp) => {
  for (let seed = 1; seed <= SEQUENCES; seed++) {
    const sequence = new Sequence(seed, tcp)
    sequence.run()
    if (sequence.problem)
      expect.unreachable(`seed ${seed}: ${sequence.problem}: ${sequence.log.join(", ")}`)
  }
})

/** A TCP endpoint that reads at every change, and the raw end of its peer. */
class EndpointSequence {
  readonly log: string[] = []
  problem: string | undefined
  private readonly random: (below: number) => number
  private accepted = 0
  private received = 0
  private nested = 0
  private serverFin = false
  private serverClosed = false
  /** The server reset the connection without a FIN, which one `ECONNRESET` must report. */
  private resetFirst = false
  private reported = 0

  constructor(
    seed: number,
    private readonly client: KernelSocketEndpoint,
  ) {
    this.random = randomFrom(seed)
  }

  run(): void {
    const [own, server] = LoopbackSocket.pair(
      () => {},
      (length) => new Uint8Array(length),
    )
    server.receive({ data() {}, end() {} })
    this.client.onStateChange(() => this.changed(server))
    if (this.random(2) === 0) this.step(server)
    this.client.attachLoopback(own, undefined, undefined)
    for (let step = 0; step < STEPS && !this.problem; step++) this.step(server)
    this.report(this.client.takeSoError())
    if (this.received !== this.accepted) this.problem ??= "bytes were lost"
    if (this.reported !== Number(this.resetFirst))
      this.problem ??= `the reset was reported ${this.reported} times`
  }

  private step(server: LoopbackSocket): void {
    const kind = this.random(16)
    if (kind < 7) this.serve(server)
    else if (kind < 13) this.send()
    else if (kind === 13) this.shutdown(server)
    else if (this.random(3) === 0) this.close(server, kind === 14)
  }

  private serve(server: LoopbackSocket): void {
    const length = this.random(4)
    this.log.push(`server writes ${length}`)
    if (!this.serverFin && !this.serverClosed) this.accepted += length
    server.write(new Uint8Array(length))
  }

  private send(): void {
    const errno = this.random(2) === 0 ? this.client.takeSendError() : 0
    this.log.push(`client sends, pending ${errno}`)
    if (errno !== 0) return this.report(errno)
    const sent = this.client.writeBytes(new Uint8Array(1))
    if (sent.kind === SocketCallResult.Error) this.report(sent.errno)
  }

  private report(errno: number): void {
    if (errno === ECONNRESET) this.reported++
  }

  private shutdown(server: LoopbackSocket): void {
    const ours = this.random(2) === 0
    this.log.push(`${ours ? "client" : "server"} shuts down writes`)
    if (ours) return void this.client.shutdown(NetShutdownHow.WR)
    if (!this.serverClosed) this.serverFin = true
    server.shutdown()
  }

  private close(server: LoopbackSocket, reset: boolean): void {
    this.log.push(`server ${reset ? "resets" : "closes"}`)
    if (!this.serverClosed) this.resetFirst = reset && !this.serverFin
    this.serverClosed = true
    server.close(reset)
  }

  private changed(server: LoopbackSocket): void {
    this.received += this.client.consumeBytes(WINDOW).length
    const { hangup, rdhup } = this.client.readiness()
    this.log.push(`(client has ${this.received}${hangup || rdhup ? " and the end" : ""}`)
    if ((hangup || rdhup) && this.received !== this.accepted)
      this.problem ??= "the end came before bytes"
    for (let more = this.random(3); more > 0 && this.nested < NESTED_STEPS; more--) {
      this.nested++
      this.step(server)
    }
    this.log.push(")")
  }
}

test("a TCP endpoint sees the end after every byte, and one error for a reset", async () => {
  const namespace = await NetNamespace.create()
  const table = new KernelSocketTable(namespace)
  try {
    for (let seed = 1; seed <= SEQUENCES; seed++) {
      const client = table.createSocket(NetDomain.INET4, NetType.STREAM, NetProtocol.DEFAULT)
      if ("error" in client) throw new Error(`socket: ${client.error}`)
      const sequence = new EndpointSequence(seed, client)
      sequence.run()
      table.onLastRef(client.id)
      if (sequence.problem)
        expect.unreachable(`seed ${seed}: ${sequence.problem}: ${sequence.log.join(", ")}`)
    }
  } finally {
    table.dispose()
    namespace.dispose()
  }
})
