/** The name server on port 53, asked as programs ask it, with other computers that a test plays. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  DnsRcode,
  DnsType,
  nameQuery,
  responseRcode,
  withId,
} from "../../../browser/net/dns-message.ts"
import {
  NetConnectError,
  type NetOutboundTarget,
  type NetResolve,
} from "../../../browser/net/outbound.ts"
import { answer, type Table } from "../../../../waffle-relay/conformance/lab/dns.ts"
import {
  Kernel,
  Errno,
  NONE,
  P,
  PAGE_OWNER,
  kernelLayout,
  SharedStore,
  type Address,
  Domain,
  NetErrno,
  newAddress,
  newReceived,
  Shut,
  type Sockets,
  SocketType,
} from "../core.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { DNS_PORT } from "../../../browser/net/net-constants.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { memoryFor, pageCore } from "../page/api/memory.ts"
import { Names } from "../page/api/network/names.ts"

const TABLE: Table = {
  "one.test": { A: ["11.250.1.20"] },
  // Too many for a datagram without EDNS.
  "many.test": { A: Array.from({ length: 40 }, (_, i) => `11.250.2.${i + 1}`) },
}
const TRUNCATED = 0x0200
const MOST_QUESTIONS = 64
const LIMIT_MS = 10_000
const tick = (): Promise<void> => Bun.sleep(1)
const u16 = (bytes: Uint8Array, at: number): number => (bytes[at]! << 8) | bytes[at + 1]!
const fromTable: NetResolve = async (query) =>
  new Uint8Array(answer(TABLE, Buffer.from(query))!.message)

let outside: Outside
let one: Kernel
let sockets: Sockets
beforeEach(async () => {
  const layout = kernelLayout({ pages: 64 })
  const { memory, core: modules } = memoryFor(layout)
  SharedStore.format(memory, layout, false)
  one = new Kernel(memory, layout, 0)
  sockets = addedTo(one).sockets
  const page = new Kernel(memory, layout, PAGE_OWNER)
  outside = await Outside.start(page, { core: pageCore(page, modules) })
})
afterEach(() => outside.stop())

/** A program with a socket. */
class Program {
  readonly slot = one.createHost(0)
  readonly file: number
  private readonly fd: number
  constructor(
    gateway: number,
    private readonly type: SocketType,
  ) {
    one.setProc(this.slot, P.Gateway, gateway)
    this.fd = sockets.open(this.slot, Domain.INET4, type, true, true)
    this.file = one.file(this.slot, this.fd)
  }
  connect(address: Partial<Address>): number {
    return sockets.connect(this.slot, this.file, { ...newAddress(), ...address }, true)
  }
  ask(message: Uint8Array): void {
    expect(sockets.send(this.slot, this.file, message, { ...newAddress(), port: DNS_PORT })).toBe(
      message.length,
    )
  }
  /** Asks over a socket of its type. */
  say(message: Uint8Array): void {
    if (this.type === SocketType.DGRAM) return this.ask(message)
    expect(this.connect({ port: DNS_PORT })).toBe(0)
    const framed = overStream(message)
    expect(sockets.write(this.slot, this.file, false, framed)).toBe(framed.length)
  }
  async hear(): Promise<Uint8Array> {
    const into = new Uint8Array(70_000)
    for (;;) {
      const from = newReceived()
      const count =
        this.type === SocketType.DGRAM
          ? sockets.receive(this.slot, this.file, false, into, false, from)
          : sockets.read(this.slot, this.file, false, into, false)
      if (count === -Errno.AGAIN) {
        await tick()
        continue
      }
      if (this.type === SocketType.DGRAM) expect(from.port).toBe(DNS_PORT)
      return into.slice(0, Math.max(0, count))
    }
  }
  close(): void {
    one.close(this.slot, this.fd)
  }
  end(): void {
    one.end(this.slot, 0)
  }
}
const question = (name: string, id: number, type: DnsType = DnsType.A): Uint8Array =>
  withId(nameQuery(name, type)!, id)
async function answerOf(gateway: number, message: Uint8Array): Promise<Uint8Array> {
  const program = new Program(gateway, SocketType.DGRAM)
  program.ask(message)
  const heard = await program.hear()
  program.end()
  return heard
}

test("a program hears the answer under its own number, and its connection carries the name", async () => {
  const [targets, ids]: [NetOutboundTarget[], number[]] = [[], []]
  const gateway = await outside.gateway({
    resolve: (query, signal) => (ids.push(u16(query, 0)), fromTable(query, signal)),
    connect: (target) => (
      targets.push(target),
      Promise.reject(new NetConnectError("ECONNREFUSED", target.host))
    ),
  })
  const heard = [
    await answerOf(gateway, question("One.test", 7)),
    await answerOf(gateway, question("one.test", 7)),
  ]
  for (const message of heard)
    expect([u16(message, 0), responseRcode(message), Array.from(message.slice(-4))]).toEqual([
      7,
      DnsRcode.NoError,
      [11, 250, 1, 20],
    ])
  expect(new Set(ids).size).toBe(2)
  for (const last of [20, 21]) {
    const program = new Program(gateway, SocketType.STREAM)
    expect(
      program.connect({ port: 80, isLocal: false, host: Uint8Array.of(11, 250, 1, last) }),
    ).toBe(-NetErrno.INPROGRESS)
    while (targets.length < last - 19) await tick()
    program.end()
  }
  expect(targets).toEqual([
    { host: "11.250.1.20", port: 80, names: ["one.test"] },
    { host: "11.250.1.21", port: 80 },
  ])
})

test("an answer that the page keeps in a Buffer stays as it was", async () => {
  // Its `slice` makes no copy, and the program hears the answer under its own number.
  let kept = Buffer.alloc(0)
  let id = 0
  const gateway = await outside.gateway({
    resolve: async (query, signal) => {
      id = u16(query, 0)
      return (kept = Buffer.from(await fromTable(query, signal)))
    },
  })
  expect(u16(await answerOf(gateway, question("one.test", 7)), 0)).toBe(7)
  expect(u16(kept, 0)).toBe(id)
})
test("each question goes the way of the process that sent it, and one without a way learns nothing", async () => {
  const asked: string[] = []
  const way = (name: string): Promise<number> =>
    outside.gateway({ resolve: (query, signal) => (asked.push(name), fromTable(query, signal)) })
  const [first, second] = [await way("first"), await way("second")]
  const codes: number[] = []
  for (const gateway of [second, first, 0, second + 100])
    codes.push(responseRcode(await answerOf(gateway, question("one.test", 1))))
  expect(codes).toEqual([DnsRcode.NoError, DnsRcode.NoError, DnsRcode.ServFail, DnsRcode.ServFail])
  expect(asked).toEqual(["second", "first"])
})

test("an answer that is too long for a datagram comes over a stream", async () => {
  const gateway = await outside.gateway({ resolve: fromTable })
  const message = question("many.test", 9)
  const cut = await answerOf(gateway, message)
  expect([cut.length <= 512, (u16(cut, 2) & TRUNCATED) !== 0]).toEqual([true, true])
  const program = new Program(gateway, SocketType.STREAM)
  expect(program.connect({ port: DNS_PORT })).toBe(0)
  const framed = Uint8Array.of(0, message.length, ...message)
  // Two questions, the first with the beginning of the second behind it, and then the end of what it sends.
  for (const piece of [Uint8Array.of(...framed, ...framed.subarray(0, 1)), framed.subarray(1)]) {
    expect(sockets.write(program.slot, program.file, false, piece)).toBe(piece.length)
    await tick()
  }
  sockets.shutdown(program.file, Shut.WRITE)
  let whole = new Uint8Array(0)
  for (let more = await program.hear(); more.length > 0; more = await program.hear())
    whole = Uint8Array.of(...whole, ...more)
  const length = u16(whole, 0)
  expect(whole.length).toBe(2 * (length + 2))
  for (const at of [2, length + 4])
    expect([u16(whole, at), u16(whole, at + 2) & TRUNCATED, u16(whole, at + 6)]).toEqual([9, 0, 40])
  program.end()
})

test("what is no answer to the question is none, and nothing is learned from it", async () => {
  const targets: NetOutboundTarget[] = []
  const wrong: readonly NetResolve[] = [
    async (query, signal) => withId(await fromTable(query, signal), u16(query, 0) ^ 1),
    (query, signal) => fromTable(question("many.test", u16(query, 0)), signal),
    () => Promise.reject(new Error("no")),
    () => Promise.resolve(new Uint8Array(3)),
  ]
  for (const resolve of wrong) {
    const gateway = await outside.gateway({
      resolve,
      connect: (target) => (
        targets.push(target),
        Promise.reject(new NetConnectError("ECONNREFUSED", target.host))
      ),
    })
    expect(responseRcode(await answerOf(gateway, question("one.test", 5)))).toBe(DnsRcode.ServFail)
    const before = targets.length
    const program = new Program(gateway, SocketType.STREAM)
    program.connect({ port: 80, isLocal: false, host: Uint8Array.of(11, 250, 1, 20) })
    while (targets.length === before) await tick()
    program.end()
  }
  expect(targets.every(({ names }) => names === undefined)).toBe(true)
  const gateway = await outside.gateway({ resolve: fromTable })
  expect(responseRcode(await answerOf(gateway, question("one.test", 5).subarray(0, 20)))).toBe(
    DnsRcode.FormErr,
  )
})

test(
  "questions that nobody answers end after two seconds, and more than 64 at once are not asked",
  async () => {
    const aborted: boolean[] = []
    const gateway = await outside.gateway({
      resolve: (_, signal) =>
        new Promise(() => signal.addEventListener("abort", () => aborted.push(true))),
    })
    const program = new Program(gateway, SocketType.DGRAM)
    const began = performance.now()
    for (let id = 0; id <= MOST_QUESTIONS; id++) program.ask(question("one.test", id))
    const first = await program.hear()
    expect([u16(first, 0), responseRcode(first), aborted.length]).toEqual([
      MOST_QUESTIONS,
      DnsRcode.ServFail,
      0,
    ])
    for (let left = MOST_QUESTIONS; left > 0; left--)
      expect(responseRcode(await program.hear())).toBe(DnsRcode.ServFail)
    expect(performance.now() - began).toBeGreaterThan(1900)
    expect(aborted.length).toBe(MOST_QUESTIONS)
    program.end()
    // And then there is room again.
    const answers = await outside.gateway({ resolve: fromTable })
    expect(responseRcode(await answerOf(answers, question("one.test", 1)))).toBe(DnsRcode.NoError)
  },
  LIMIT_MS,
)

/** Other computers that hear questions about these names and answer none. */
class Silent extends Names {
  constructor(names: readonly string[]) {
    super(Object.fromEntries(names.map((name) => [name, { isSilent: true }])))
  }
  async heard(name: string): Promise<void> {
    while (this.about(name).length === 0) await tick()
  }
  isOver(name: string): boolean {
    return this.about(name).every(({ signal }) => signal.aborted)
  }
  /** Nobody wants the answer any more, or none came in time. */
  why(name: string): string {
    return (this.about(name)[0]!.signal.reason as DOMException).name
  }
}
const overStream = (message: Uint8Array): Uint8Array =>
  Uint8Array.of(message.length >> 8, message.length & 0xff, ...message)
const LEAVES = {
  ends: (program: Program) => program.end(),
  "closes its socket": (program: Program) => program.close(),
} as const

const KINDS = [
  [SocketType.DGRAM, "datagram.test", "other-datagram.test"],
  [SocketType.STREAM, "stream.test", "other-stream.test"],
] as const

for (const [how, leave] of Object.entries(LEAVES))
  test(
    `a question is over when the program that asked ${how}, and another one goes on`,
    async () => {
      const silent = new Silent(KINDS.flatMap(([, name, other]) => [name, other]))
      const gateway = await outside.gateway(silent.way)
      const ask = async (type: SocketType, name: string): Promise<Program> => {
        const program = new Program(gateway, type)
        program.say(question(name, 1))
        await silent.heard(name)
        return program
      }
      const why = async (name: string): Promise<string> => {
        while (!silent.isOver(name)) await tick()
        return silent.why(name)
      }
      for (const [type, name, other] of KINDS) {
        await ask(type, other)
        leave(await ask(type, name))
      }
      const reasons = KINDS.map(([, name, other]) => Promise.all([name, other].map(why)))
      expect(await Promise.all(reasons)).toEqual(KINDS.map(() => ["AbortError", "TimeoutError"]))
    },
    LIMIT_MS,
  )

test("a program that only ends what it says still gets the answer", async () => {
  const [asked, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const gateway = await outside.gateway({
    resolve: async (query, signal) => {
      asked.resolve()
      await go.promise
      signal.throwIfAborted()
      return fromTable(query, signal)
    },
  })
  const program = new Program(gateway, SocketType.STREAM)
  program.say(question("one.test", 3))
  await asked.promise
  sockets.shutdown(program.file, Shut.WRITE)
  for (let turn = 0; turn < 20; turn++) await tick()
  go.resolve()
  expect(responseRcode((await program.hear()).subarray(2))).toBe(DnsRcode.NoError)
})

test("all questions are over as soon as the way out stops, and nobody asks another one", async () => {
  const names = KINDS.map(([, name]) => name)
  const silent = new Silent(names)
  const gateway = await outside.gateway(silent.way)
  for (const [type, name] of KINDS) {
    new Program(gateway, type).say(question(name, 1))
    await silent.heard(name)
  }
  const stopped = outside.stop()
  expect(names.map((name) => silent.isOver(name))).toEqual([true, true])
  await stopped
  const late = await outside.endable(async ({ signal }) => signal.aborted)
  expect(late).toBe(true)
})

test("no program gets the port, whichever address it asks for", () => {
  const bound = [SocketType.DGRAM, SocketType.STREAM].flatMap((type) =>
    [false, true].map((isAny) => {
      const program = new Program(0, type)
      const answer = sockets.bind(program.file, { ...newAddress(), port: DNS_PORT, isAny })
      program.end()
      return answer
    }),
  )
  expect(bound).toEqual(bound.map(() => -Errno.ACCES))
  expect(one.audit()).toEqual([])
  expect(one.find(999)).toBe(NONE)
})
