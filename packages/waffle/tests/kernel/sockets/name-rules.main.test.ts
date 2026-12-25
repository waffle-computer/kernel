/** What the name server on port 53 makes of long answers, bad questions and many streams, and which names it keeps. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import {
  NetConnectError,
  type NetOutboundTarget,
  type NetResolve,
} from "../../../browser/net/outbound.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { DNS_PORT } from "../../../kernel/sockets/names.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { query, Rcode, responseWith, RrType, truncated, type Rr } from "../../dns-lab.ts"
import {
  type Address,
  Domain,
  Errno,
  Kernel,
  kernelLayout,
  NetErrno,
  newAddress,
  newMemory,
  newReceived,
  P,
  PAGE_OWNER,
  SharedStore,
  Shut,
  type Sockets,
  SocketType,
} from "../core.ts"

const TXT = 16
const OPT = 41
const FORMERR = 1
const NOTIMP = 4
const TRUNCATED = 0x0200
const RCODE = 15
const MOST_STREAMS = 16
/** After so long the server closes a stream on which nothing comes. */
const IDLE_MS = 10_000
/** What the server may take longer for one stream than for another. */
const GIVEN_UP_MS = 1000
const SLOW_MS = 40_000
const LONG_LIFE = 300
const ADDRESS = [203, 0, 113, 9]

let outside: Outside
let one: Kernel
let sockets: Sockets
beforeAll(async () => {
  const layout = kernelLayout({ pages: 256 })
  const memory = newMemory(layout)
  SharedStore.format(memory, layout, false)
  one = new Kernel(memory, layout, 0)
  sockets = addedTo(one).sockets
  outside = await Outside.start(new Kernel(memory, layout, PAGE_OWNER))
})
afterAll(() => outside.stop())

const u16 = (bytes: Uint8Array, at: number): number => (bytes[at]! << 8) | bytes[at + 1]!
const code = (message: Uint8Array): number => u16(message, 2) & RCODE
const isCut = (message: Uint8Array): boolean => (u16(message, 2) & TRUNCATED) !== 0
async function until(isSo: () => boolean): Promise<void> {
  const end = performance.now() + SLOW_MS / 2
  while (!isSo()) {
    if (performance.now() > end) throw new Error("it never came")
    await Bun.sleep(2)
  }
}

function joined(first: Uint8Array, second: Uint8Array): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(first.length + second.length)
  all.set(first)
  all.set(second, first.length)
  return all
}

/** A program with one socket. */
class Program {
  readonly slot = one.createHost(0)
  readonly file: number
  /** What it was sent and has not looked at. */
  heard = new Uint8Array(0)
  constructor(gateway: number, type: SocketType, domain = Domain.INET4) {
    one.setProc(this.slot, P.Gateway, gateway)
    this.file = one.file(this.slot, sockets.open(this.slot, domain, type, true, true))
  }
  send(message: Uint8Array): void {
    const to = { ...newAddress(), port: DNS_PORT }
    expect(sockets.send(this.slot, this.file, message, to)).toBe(message.length)
  }
  /** The next datagram, or undefined when there is none yet. */
  datagram(): Uint8Array | undefined {
    const into = new Uint8Array(70_000)
    const count = sockets.receive(this.slot, this.file, false, into, false, newReceived())
    return count === -Errno.AGAIN ? undefined : into.slice(0, count)
  }
  async answer(): Promise<Uint8Array> {
    let message: Uint8Array | undefined
    await until(() => (message = this.datagram()) !== undefined)
    return message!
  }
  /** Connects to the name server. */
  call(): this {
    expect(sockets.connect(this.slot, this.file, { ...newAddress(), port: DNS_PORT }, true)).toBe(0)
    return this
  }
  write(bytes: Uint8Array): number {
    return sockets.write(this.slot, this.file, false, bytes)
  }
  /** Whether the other side has closed the stream. What came before is in `heard`. */
  isOver(): boolean {
    const into = new Uint8Array(65_536)
    for (;;) {
      const count = sockets.read(this.slot, this.file, false, into, false)
      if (count === -Errno.AGAIN) return false
      if (count <= 0) return true
      this.heard = joined(this.heard, into.subarray(0, count))
    }
  }
  end(): void {
    one.end(this.slot, 0)
  }
}
const framed = (message: Uint8Array): Uint8Array =>
  Uint8Array.of(message.length >> 8, message.length & 255, ...message)
/** `message` with a record that says how long a datagram may be. */
function withEdns(message: Uint8Array, size: number): Uint8Array {
  const longer = Uint8Array.of(...message, 0, 0, OPT, size >> 8, size & 255, 0, 0, 0, 0, 0, 0)
  longer[11]!++
  return longer
}
const address = (name: string, ttl = LONG_LIFE, data = ADDRESS): Rr => ({
  name,
  type: RrType.A,
  ttl,
  data,
})
/** The text of a record with `size` bytes, in pieces of at most 255. */
function textOf(size: number): number[] {
  const pieces = Array.from({ length: Math.ceil(size / 256) }, (_, i) =>
    Math.min(255, size - 256 * i - 1),
  )
  return pieces.flatMap((length) => [length].concat(Array.from({ length }, () => 120)))
}
/** A way out whose name server gives a text of so many bytes. */
const textWay =
  (size: number): NetResolve =>
  async (asked) =>
    responseWith(asked, [{ name: "text.test", type: TXT, ttl: 1, data: textOf(size) }])

/** A way out that gives the answers of `replies`, and remembers what it was to connect to. */
async function learner(replies: Readonly<Record<string, (asked: Uint8Array) => Uint8Array>>) {
  const targets: NetOutboundTarget[] = []
  const gateway = await outside.gateway({
    resolve: async (asked) => {
      const length = asked[12]!
      return replies[new TextDecoder().decode(asked.subarray(13, 13 + length))]!(asked)
    },
    connect: (target) => {
      targets.push(target)
      return Promise.reject(new NetConnectError("ECONNREFUSED", target.host))
    },
  })
  return {
    gateway,
    async ask(name: string): Promise<Uint8Array> {
      const program = new Program(gateway, SocketType.DGRAM)
      program.send(query(name, RrType.A))
      const answer = await program.answer()
      program.end()
      return answer
    },
    /** What the page is told when a program connects to `host`. */
    async names(host: readonly number[], domain = Domain.INET4) {
      const program = new Program(gateway, SocketType.STREAM, domain)
      const before = targets.length
      const to: Address = {
        ...newAddress(),
        domain,
        port: 80,
        isLocal: false,
        host: Uint8Array.from(host),
      }
      expect(sockets.connect(program.slot, program.file, to, true)).toBe(-NetErrno.INPROGRESS)
      await until(() => targets.length > before)
      program.end()
      return targets.at(-1)!.names
    },
  }
}

const LENGTHS = [
  { edns: undefined, size: 400, cut: false },
  { edns: undefined, size: 600, cut: true },
  { edns: 1232, size: 1000, cut: false },
  { edns: 1232, size: 1300, cut: true },
  // Less than every program must take counts as that.
  { edns: 100, size: 400, cut: false },
  { edns: 65_000, size: 3900, cut: false },
  { edns: 65_000, size: 4200, cut: true },
]
test("a program says how long a datagram may be, up to 4096 bytes, and a longer answer is cut", async () => {
  for (const { edns, size, cut } of LENGTHS) {
    const program = new Program(await outside.gateway({ resolve: textWay(size) }), SocketType.DGRAM)
    const question = query("text.test", TXT)
    program.send(edns === undefined ? question : withEdns(question, edns))
    const answer = await program.answer()
    expect([edns, size, isCut(answer), answer.length > size]).toEqual([edns, size, cut, !cut])
    program.end()
  }
})

test("bad questions are refused, and what is no question gets no answer", async () => {
  const asked: Uint8Array[] = []
  const gateway = await outside.gateway({
    resolve: async (message) => (asked.push(message), responseWith(message, [])),
  })
  const good = query("a.test", RrType.A)
  const changed = (at: number, ...bytes: number[]): Uint8Array => {
    const copy = good.slice()
    copy.set(bytes, at)
    return copy
  }
  const twice = Uint8Array.of(...withEdns(good, 1232), ...withEdns(good, 1232).subarray(-11))
  twice[11] = 2
  const long = new Uint8Array(600)
  long.set(good)
  const refused: readonly (readonly [string, Uint8Array, number])[] = [
    ["another kind of request", changed(2, 0x10), NOTIMP],
    ["another class", changed(good.length - 2, 0, 3), NOTIMP],
    ["cut", good.subarray(0, 15), FORMERR],
    ["a name that points forward", changed(12, 0xc0, 20), FORMERR],
    ["two sizes", twice, FORMERR],
    ["too long", long, FORMERR],
  ]
  const program = new Program(gateway, SocketType.DGRAM)
  for (const [what, message, right] of refused) {
    program.send(message)
    expect([what, code(await program.answer())]).toEqual([what, right])
  }
  expect(asked.length).toBe(0)
  // The answer to the good question is the first that comes.
  program.send(responseWith(good, []))
  program.send(good.subarray(0, 11))
  const last = good.slice()
  last[1] = 0x77
  program.send(last)
  const answer = await program.answer()
  expect([u16(answer, 0), code(answer), asked.length]).toEqual([0x1277, Rcode.NoError, 1])
  program.end()
})

test("an answer may write the name of its question in other letters", async () => {
  const gateway = await outside.gateway({
    resolve: async (asked) => {
      const other = query("A.TeSt", RrType.A)
      other.set(asked.subarray(0, 2))
      return responseWith(other, [address("a.TEST")])
    },
  })
  const program = new Program(gateway, SocketType.DGRAM)
  program.send(query("a.test", RrType.A))
  expect(code(await program.answer())).toBe(Rcode.NoError)
  program.end()
})

test(
  "an address keeps the names of whole answers only, for as long as they are valid",
  async () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      address("large", LONG_LIFE, [203, 0, 113, i + 1]),
    )
    const { ask, names } = await learner({
      one: (asked) => responseWith(asked, [address("one")]),
      two: (asked) => responseWith(asked, [address("two")]),
      three: (asked) => truncated(responseWith(asked, [address("three")])),
      brief: (asked) => responseWith(asked, [address("brief", 2)]),
      large: (asked) => responseWith(asked, many),
    })
    await ask("one")
    await ask("two")
    // Its sender had cut it, so it may lack some addresses.
    expect(isCut(await ask("three"))).toBe(true)
    expect(await names(ADDRESS)).toEqual(["two", "one"])
    await ask("brief")
    const brief = performance.now()
    // The newest two.
    const soon = await names(ADDRESS)
    if (performance.now() - brief < 2000) expect(soon).toEqual(["brief", "two"])
    await Bun.sleep(2100)
    expect(await names(ADDRESS)).toEqual(["two"])
    // This one was whole, and the name server itself cut it for the program.
    expect(isCut(await ask("large"))).toBe(true)
    expect(await names([203, 0, 113, 40])).toEqual(["large"])
  },
  SLOW_MS,
)

test("a socket of IPv6 that connects to an address of IPv4 tells the same names, and another way none", async () => {
  const replies = { one: (asked: Uint8Array) => responseWith(asked, [address("one")]) }
  const [first, second] = [await learner(replies), await learner(replies)]
  await first.ask("one")
  const mapped = Array.from({ length: 10 }, () => 0).concat([255, 255], ADDRESS)
  expect(await first.names(mapped, Domain.INET6)).toEqual(["one"])
  expect(await first.names([203, 0, 113, 10])).toBeUndefined()
  expect(await second.names(ADDRESS)).toBeUndefined()
})

test(
  "sixteen streams are served at once, and one that ends makes room",
  async () => {
    const gateway = await outside.gateway({ resolve: textWay(100) })
    const stream = (): Program => new Program(gateway, SocketType.STREAM).call()
    const question = framed(query("text.test", TXT))
    const all: Program[] = []
    // Each is served before the next one comes.
    for (let i = 0; i < MOST_STREAMS; i++) {
      const next = stream()
      all.push(next)
      next.write(question)
      await until(() => (next.isOver(), next.heard.length > 100))
    }
    const refused = stream()
    await until(() => refused.isOver())
    expect(refused.heard.length).toBe(0)
    expect(all.some((program) => program.isOver())).toBe(false)
    for (const program of all) program.end()
    // The server sees these ends a little later.
    let fresh = stream()
    await until(() => {
      fresh.write(question)
      if (fresh.isOver() && fresh.heard.length === 0) fresh = stream()
      return fresh.heard.length > 100
    })
    fresh.end()
    refused.end()
  },
  SLOW_MS,
)

test(
  "streams whose programs leave while the server writes to them make room at once",
  async () => {
    const gateway = await outside.gateway({ resolve: textWay(60_000) })
    const question = framed(query("text.test", TXT))
    const stalled = Array.from({ length: MOST_STREAMS }, () =>
      new Program(gateway, SocketType.STREAM).call(),
    )
    // Forty answers are more than a stream holds, and nobody reads them.
    for (const program of stalled) for (let i = 0; i < 40; i++) program.write(question)
    await Bun.sleep(200)
    for (const program of stalled) program.end()
    const began = performance.now()
    let fresh = new Program(gateway, SocketType.STREAM).call()
    fresh.write(question)
    await until(() => {
      if (fresh.isOver() && fresh.heard.length === 0) {
        fresh = new Program(gateway, SocketType.STREAM).call()
        fresh.write(question)
      }
      return fresh.heard.length > 60_000
    })
    // Sooner than the server gives up an idle stream.
    expect(performance.now() - began).toBeLessThan(IDLE_MS - 1000)
    fresh.end()
  },
  SLOW_MS,
)

test(
  "a stream ends when nothing comes, when nobody reads, and when a question is too long",
  async () => {
    const gateway = await outside.gateway({ resolve: textWay(60_000) })
    const stream = (): Program => new Program(gateway, SocketType.STREAM).call()
    const [idle, deaf, wrong] = [stream(), stream(), stream()]
    const began = performance.now()
    const question = framed(query("text.test", TXT))
    for (let i = 0; i < 40; i++) deaf.write(question)
    // It says that more than 4096 bytes follow.
    wrong.write(Uint8Array.of(0x20, 0))
    await until(() => wrong.isOver())
    expect(performance.now() - began).toBeLessThan(IDLE_MS - 1000)
    expect(idle.isOver()).toBe(false)
    await until(() => idle.isOver())
    expect(performance.now() - began).toBeGreaterThan(IDLE_MS - 100)
    // The server gave this one up a moment later. Whoever reads before that gets the next answer.
    await Bun.sleep(GIVEN_UP_MS)
    // What it was sent before is still there, and then the end.
    await until(() => deaf.isOver())
    expect(deaf.heard.length).toBeLessThan(40 * 60_000)
    for (const program of [idle, deaf, wrong]) program.end()
  },
  SLOW_MS,
)

test("a program that has asked its last question still gets the answer", async () => {
  const gateway = await outside.gateway({
    resolve: async (asked) => {
      await Bun.sleep(50)
      return textWay(100)(asked, new AbortController().signal)
    },
  })
  const program = new Program(gateway, SocketType.STREAM).call()
  program.write(framed(query("text.test", TXT)))
  sockets.shutdown(program.file, Shut.WRITE)
  await until(() => program.isOver())
  expect(u16(program.heard, 0)).toBe(program.heard.length - 2)
  expect(program.heard.length).toBeGreaterThan(100)
  program.end()
})

test("the server's port is taken for whoever wants it on every address", () => {
  for (const domain of [Domain.INET4, Domain.INET6])
    for (const type of [SocketType.DGRAM, SocketType.STREAM]) {
      const program = new Program(0, type, domain)
      const to = { ...newAddress(), domain, port: DNS_PORT, isAny: true }
      expect([domain, type, sockets.bind(program.file, to)]).toEqual([
        domain,
        type,
        -NetErrno.ADDRINUSE,
      ])
      program.end()
    }
  expect(one.audit()).toEqual([])
})
