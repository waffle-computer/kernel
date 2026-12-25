/** The other computers for the datagrams of `libc-udp-egress.c` and `outside-datagrams.c`, as a page plays them. */
import type { NetworkEgress } from "../../../browser/net/outbound.ts"

type Way = NonNullable<NetworkEgress["datagram"]>
type Association = Awaited<ReturnType<Way["open"]>>
type Hear = Parameters<Association["onDatagram"]>[0]

const HOST = "198.51.100.7"
const PeerPort = {
  /** Sends back what it hears. For "burst" it sends many datagrams at once. */
  Echo: 7000,
  /** Answers when the program has been given the whole burst. */
  Control: 7001,
  /** Answers when the first association is closed. */
  Probe: 7002,
} as const
const BURST = { count: 1000, bytes: 1000, letter: 0x62 } as const
const encoder = new TextEncoder()
const decoder = new TextDecoder()

interface Opened {
  readonly family: 4 | 6
  isClosed: boolean
}
export class DatagramPeers {
  readonly opened: Opened[] = []
  /** What has left for the echo, in order. */
  readonly left: string[] = []
  private gate = Promise.withResolvers<void>()
  private isHeld = false
  private readonly burst = Promise.withResolvers<void>()
  private readonly firstClosed = Promise.withResolvers<void>()

  readonly way: NetworkEgress = {
    datagram: { open: (family) => Promise.resolve(this.open(family)) },
  }
  /** Nothing leaves until `letGo`. */
  hold(): void {
    this.isHeld = true
  }
  letGo(): void {
    this.isHeld = false
    this.gate.resolve()
    this.gate = Promise.withResolvers()
  }

  private open(family: 4 | 6): Association {
    const one: Opened = { family, isClosed: false }
    const closed = Promise.withResolvers<undefined>()
    this.opened.push(one)
    let hear: Hear | undefined
    const answer = (port: number, bytes: Uint8Array): void => {
      if (!one.isClosed) hear?.({ address: HOST, family: "IPv4", port }, bytes)
    }
    return {
      closed: closed.promise,
      onDatagram: (handler) => void (hear = handler),
      writable: () => (this.isHeld ? this.gate.promise : Promise.resolve()),
      trySend: ({ host, port }, bytes) => {
        if (this.isHeld) return false
        // One for a computer that nobody knows is lost, as everywhere.
        const copy = bytes.slice()
        if (host === HOST) setTimeout(() => this.arrive(port, copy, (own) => answer(port, own)))
        return true
      },
      close: () => {
        one.isClosed = true
        if (one === this.opened[0]) this.firstClosed.resolve()
        closed.resolve(undefined)
      },
    }
  }
  private arrive(port: number, bytes: Uint8Array, answer: (bytes: Uint8Array) => void): void {
    const say = (text: string) => (): void => answer(encoder.encode(text))
    if (port === PeerPort.Control) void this.burst.promise.then(say("ready"))
    if (port === PeerPort.Probe) void this.firstClosed.promise.then(say("released"))
    if (port !== PeerPort.Echo) return
    const text = decoder.decode(bytes)
    this.left.push(text)
    if (text !== "burst") return answer(bytes)
    for (let at = 0; at < BURST.count; at++) answer(new Uint8Array(BURST.bytes).fill(BURST.letter))
    this.burst.resolve()
  }
}
