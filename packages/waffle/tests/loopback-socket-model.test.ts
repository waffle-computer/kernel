// Generated sequences of what both ends of a loopback stream can do, some from inside a reader's
// callbacks and some of those throwing, checked against a small model of what Linux would do.
import { expect, test } from "bun:test"
import { LoopbackSocket, type SocketSink } from "../browser/net/loopback-socket.js"
import { AGAIN } from "../browser/net/protocol.js"
import { KEPT_FAILURES } from "../browser/net/run-all.js"
import { TCP_PIPE, TCP_RESET } from "../browser/net/tcp-status.js"

const SEQUENCES = 4000
const STEPS = 30
const NESTED_STEPS = 60
const WINDOW = 1 << 20
const LARGE = 1 << 16
const PERIOD = 251
/** What a stream carries: each byte tells its place, so lost or reordered bytes show. */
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
    // Every fourth sequence sends enough to fill the window.
    this.large = seed % 4 === 0
    const [client, server] = LoopbackSocket.pair(
      () => {},
      (length) => new Uint8Array(length),
    )
    this.ends = [new End("client", client), new End("server", server)]
  }

  run(): void {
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
    else if (this.random(2) === 0) this.close(end, kind === 14)
  }

  private write(end: End): void {
    const length = this.large ? LARGE - this.random(3) : this.random(4)
    this.log.push(`${end.name} writes ${length}`)
    const start = this.other(end).sent % PERIOD
    const bytes = PATTERN.subarray(start, start + length)
    const expected = this.sending(end, length)
    const { socket } = end
    const written = this.tcp ? socket.writeTcp(bytes) : socket.write(bytes)
    this.check(written === expected, `the write gave ${written}, not ${expected}`)
  }

  /** What a write of `length` bytes returns, which its connection's state alone decides. */
  private sending(end: End, length: number): number {
    const peer = this.other(end)
    if (end.closed) return TCP_PIPE
    if (length === 0) return 0
    // An endpoint reports a pending reset before it writes, so here the shutdown comes first.
    if (end.fin) return TCP_PIPE
    if (peer.closed) return this.sendingLate(end, peer, length)
    const count = Math.min(length, WINDOW - peer.inFlight)
    peer.sent += count
    return count || AGAIN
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
        const start = end.given % PERIOD
        const expected = PATTERN.subarray(start, start + bytes.length)
        this.check(Buffer.compare(bytes, expected) === 0, `${name} got the wrong bytes`)
        this.check(!end.heardEnd && end.heardClose === undefined, `${name} got bytes after the end`)
        end.given += bytes.length
        this.check(end.given <= end.sent, `${name} got bytes nobody sent`)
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
