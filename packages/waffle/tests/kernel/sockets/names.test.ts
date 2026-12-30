/** The name server on port 53, asked as programs ask it, with other computers that a test plays. */
import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test"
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
import { inet } from "../core/socket-steps.ts"
import { Domain, NetErrno, SocketType } from "../../../kernel/tables/sockets.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { nextTurn } from "../../../kernel/tables/sleep.ts"
import { DNS_PORT } from "../../../browser/net/net-constants.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import type { Beside } from "../page/beside.ts"
import { Names } from "../page/api/network/names.ts"
import { Client, everywhere, here, type Line, newPage } from "./clients.ts"
import { chooseForFile } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"

await chooseForFile(afterAll)

const TABLE: Table = {
  "one.test": { A: ["11.250.1.20"] },
  // Too many for a datagram without EDNS.
  "many.test": { A: Array.from({ length: 40 }, (_, i) => `11.250.2.${i + 1}`) },
}
const TRUNCATED = 0x0200
const MOST_QUESTIONS = 64
const LIMIT_MS = 30_000
const QUESTION_MS = 2000
const u16 = (bytes: Uint8Array, at: number): number => (bytes[at]! << 8) | bytes[at + 1]!
const fromTable: NetResolve = async (query) =>
  new Uint8Array(answer(TABLE, Buffer.from(query))!.message)

let outside: Outside
let beside: Beside
beforeEach(async () => {
  const made = newPage(kernelLayout({ pages: 64 }))
  beside = made.beside
  outside = await Outside.start(made.page, { core: made.core })
})
afterEach(async () => {
  jest.useRealTimers()
  await outside.stop()
})

/** A program with a socket. */
class Program {
  private readonly client: Client
  readonly line: Line
  constructor(
    gateway: number,
    private readonly type: SocketType,
  ) {
    this.client = new Client(beside, gateway)
    this.line = this.client.open(Domain.INET4, type)
  }
  ask(message: Uint8Array): void {
    expect(this.line.sendTo(message, here(DNS_PORT))).toBe(message.length)
  }
  /** Asks over a socket of its type. */
  say(message: Uint8Array): void {
    if (this.type === SocketType.DGRAM) return this.ask(message)
    expect(this.line.connect(here(DNS_PORT))).toBe(0)
    const framed = overStream(message)
    expect(this.line.write(framed)).toBe(framed.length)
  }
  async hear(): Promise<Uint8Array> {
    for (;;) {
      const heard = this.look()
      if (typeof heard !== "number") return heard
      if (heard !== -Errno.AGAIN) throw new Error(`nothing comes any more: ${heard}`)
      await nextTurn()
    }
  }
  private look(): Uint8Array | number {
    if (this.type === SocketType.STREAM) return this.line.read()
    const heard = this.line.receiveFrom()
    if (typeof heard === "number") return heard
    expect(heard.from).toEqual(here(DNS_PORT))
    return heard.bytes
  }
  close(): void {
    this.line.close()
  }
  end(): void {
    this.client.end()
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
    expect(program.line.connect(inet(80, [11, 250, 1, last]))).toBe(-NetErrno.INPROGRESS)
    while (targets.length < last - 19) await nextTurn()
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
  expect(program.line.connect(here(DNS_PORT))).toBe(0)
  const framed = Uint8Array.of(0, message.length, ...message)
  // Two questions, the first with the beginning of the second behind it, and then the end of what it sends.
  for (const piece of [Uint8Array.of(...framed, ...framed.subarray(0, 1)), framed.subarray(1)]) {
    expect(program.line.write(piece)).toBe(piece.length)
    await nextTurn()
  }
  program.line.finish()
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
    program.line.connect(inet(80, [11, 250, 1, 20]))
    while (targets.length === before) await nextTurn()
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
    jest.useFakeTimers()
    for (let id = 0; id <= MOST_QUESTIONS; id++) program.ask(question("one.test", id))
    const first = await program.hear()
    expect([u16(first, 0), responseRcode(first), aborted.length]).toEqual([
      MOST_QUESTIONS,
      DnsRcode.ServFail,
      0,
    ])
    jest.advanceTimersByTime(QUESTION_MS - 1)
    expect(aborted).toHaveLength(0)
    jest.advanceTimersByTime(1)
    for (let left = MOST_QUESTIONS; left > 0; left--)
      expect(responseRcode(await program.hear())).toBe(DnsRcode.ServFail)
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
    while (this.about(name).length === 0) await nextTurn()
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
      jest.useFakeTimers()
      for (const [type, name, other] of KINDS) {
        await ask(type, other)
        leave(await ask(type, name))
      }
      // Give the server one look for departed senders while all questions are still in time.
      jest.advanceTimersByTime(QUESTION_MS / 2)
      while (!KINDS.every(([, name]) => silent.isOver(name))) await nextTurn()
      for (const [, name, other] of KINDS) {
        expect(silent.why(name)).toBe("AbortError")
        expect(silent.isOver(other)).toBe(false)
      }
      jest.advanceTimersByTime(QUESTION_MS / 2)
      for (const [, , other] of KINDS) expect(silent.why(other)).toBe("TimeoutError")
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
  program.line.finish()
  for (let turn = 0; turn < 20; turn++) await nextTurn()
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
  const { kernel } = beside.world
  const bound = [SocketType.DGRAM, SocketType.STREAM].flatMap((type) =>
    [here, everywhere].map((address) => {
      const program = new Program(0, type)
      const answer = program.line.bind(address(DNS_PORT))
      program.end()
      return answer
    }),
  )
  expect(bound).toEqual(bound.map(() => -Errno.ACCES))
  expect(auditKernel(kernel)).toEqual([])
})
