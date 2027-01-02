// Everything that arrived before the end of a connection reaches the program. Each row forces one
// order in which an answer and the end behind it can part, in the published browser client against
// the server under test, and repeats it. The same order with a target that closes normally is its
// control.
import { afterAll, expect } from "bun:test"
import type { Page } from "playwright"
import type { RunningServer } from "../launcher.ts"
import { setup } from "../support/client-page.ts"
import { newSeed } from "../support/payload.ts"
import { expectClean, onTeardown, row } from "../support/rows.ts"
import { answer, target, type Accepted, type Target } from "../support/targets.ts"
import { udpPath, type UdpPath } from "../support/udp-path.ts"
import { closeBrowser, engine } from "../support/webtransport.ts"

const HOST = "relay.conformance.test"
const ROUNDS = 10
const WINDOW = 16384
/** More than one client window, so the relay cannot read all of it before the client reads. */
const LONG = 40_000
/** Less than one client window, so all of it can wait in the client. */
const SHORT = 10_000
/** More than the relay's window, so a write of it waits for credit. */
const UPLOAD = 1 << 20
const ROW_MS = 120_000

type Carrier = "webtransport" | "websocket"
/** WebKit has no WebTransport in Playwright. */
const carriers: readonly Carrier[] =
  engine === "webkit" ? ["websocket"] : ["webtransport", "websocket"]
/** How the target ends its connection, and what a reader sees after the whole answer. */
const ends = { reset: "ECONNRESET", close: "eof" } as const
type TargetEnd = keyof typeof ends

interface Answer {
  readonly bytes: number
  /** The first wrong offset, or -1. */
  readonly mismatch: number
  readonly end: string
}

afterAll(async () => {
  await closeBrowser()
})

function endTarget({ socket }: Accepted, end: TargetEnd): void {
  if (end === "reset") socket.resetAndDestroy()
  else socket.end()
}

/** In the page: counts the carriers' streams and sockets that ended, both directions of each. */
function countEndedCarriers(): void {
  const carriersSeen = { ended: 0 }
  ;(window as any).answers = { carriersSeen }
  const ended = () => void carriersSeen.ended++
  window.WebSocket = class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols)
      this.addEventListener("close", ended)
    }
  }
  if (typeof WebTransport !== "function") return
  const create = WebTransport.prototype.createBidirectionalStream
  WebTransport.prototype.createBidirectionalStream = async function () {
    const stream = await create.call(this)
    const reader = stream.readable.getReader()
    const writer = stream.writable.getWriter()
    void Promise.allSettled([reader.closed, writer.closed]).then(ended)
    stream.readable.getReader = (() => reader) as typeof stream.readable.getReader
    stream.writable.getWriter = () => writer
    return stream
  }
}

/** In the page: `read` checks the answer up to its end, or until `most` bytes came. */
function makeReader(): void {
  const { fillPayload, answers } = window as any
  const wrongByte = (seed: number, offset: number, bytes: Uint8Array) => {
    const expected: Uint8Array = fillPayload(seed, offset, new Uint8Array(bytes.length))
    const at = bytes.findIndex((byte, index) => byte !== expected[index])
    return at < 0 ? -1 : offset + at
  }
  answers.read = async (
    { reader }: { reader: ReadableStreamDefaultReader<Uint8Array> },
    seed: number,
    most = Infinity,
  ) => {
    const got = { bytes: 0, mismatch: -1, end: "open" }
    while (got.bytes < most) {
      const next = await reader.read().catch((error) => String(error?.code ?? error))
      if (typeof next === "string") return { ...got, end: next }
      if (next.done) return { ...got, end: "eof" }
      if (got.mismatch < 0) got.mismatch = wrongByte(seed, got.bytes, next.value)
      got.bytes += next.value.length
    }
    return got
  }
}

interface Connection {
  readonly endpoint: string
  readonly token: string
  readonly host: string
  readonly carrier: Carrier
  readonly windowBytes: number
}

/** In the page: one connector of the published client, and `open` for a connection through it. */
async function makeConnector({ endpoint, token, host, carrier, windowBytes }: Connection) {
  const script = "/client.js"
  const { createRelayConnect }: typeof import("../../src/tcp-client.ts") = await import(script)
  const getToken = () => token
  const relay = createRelayConnect({ endpoint, getToken, carriers: [carrier], windowBytes })
  const open = async () => {
    const stream = await relay.connect({ host, port: 9000 }, new AbortController().signal)
    const writer = stream.writable.getWriter()
    writer.closed.catch(() => {})
    return { stream, writer, reader: stream.readable.getReader() }
  }
  Object.assign((window as any).answers, { relay, open })
}

interface World {
  readonly seed: number
  readonly page: Page
  readonly server: RunningServer
  readonly destination: Target
  readonly path: UdpPath | undefined
}

/** A page with one connector for `carrier`, and a target that answers with `length` bytes. */
async function world(carrier: Carrier, length: number): Promise<World> {
  const seed = newSeed()
  const destination = await target(answer(seed, length))
  const path = carrier === "webtransport" ? await udpPath() : undefined
  const { page, server, token } = await setup({
    destinations: [destination.destination(HOST)],
    limits: { attemptsPerMinute: 10_000 },
    webtransport: path ? { advertisedUrl: path.url } : false,
  })
  if (path) path.to(server.ready.webtransport!.port)
  await page.page.evaluate(countEndedCarriers)
  await page.page.evaluate(makeReader)
  await page.page.evaluate(makeConnector, {
    endpoint: server.endpoint,
    token,
    host: HOST,
    carrier,
    windowBytes: WINDOW,
  })
  onTeardown(() => page.page.evaluate(() => (window as any).answers?.relay.close()))
  return { seed, page: page.page, server, destination, path }
}

/** Opens a connection for each round at once and asks for every answer. */
const askAll = (page: Page) =>
  page.evaluate(async (count) => {
    const answers = (window as any).answers
    answers.all = await Promise.all(Array.from({ length: count }, () => answers.open()))
    for (const { writer } of answers.all) await writer.write(Uint8Array.of(1))
  }, ROUNDS)

/** Reads every answer that [`askAll`] asked for, then checks them and that nothing is left. */
async function readAll(
  context: { evidence(key: string, value: unknown): void },
  { page, server, destination, seed }: World,
  expected: Answer,
): Promise<void> {
  const answers = await page.evaluate((seed) => {
    const { all, read } = (window as any).answers
    return Promise.all(all.map((now: any) => read(now, seed)))
  }, seed)
  context.evidence("answers", answers)
  expect(answers).toEqual(Array.from({ length: ROUNDS }, () => expected))
  await page.evaluate(() => (window as any).answers.relay.close())
  await expectClean(server, [destination])
  await server.stop()
}

/** Opens the page's next connection and asks for the answer. Returns the target's side of it. */
async function ask({ page, destination }: World): Promise<Accepted> {
  const round = destination.accepted.length
  await page.evaluate(async () => {
    const answers = (window as any).answers
    answers.now = await answers.open()
  })
  await destination.waitAccepted(round + 1)
  return destination.accepted[round]!
}

const sendByte = (page: Page) =>
  page.evaluate(() => (window as any).answers.now.writer.write(Uint8Array.of(1)))

/** Waits in the page until the client holds `length` bytes that the program has not read. */
const untilHeld = (page: Page, length: number) =>
  page.waitForFunction(
    (length) => (window as any).answers.now.stream.counters.payloadReceived === length,
    length,
  )

/** Waits until the client of every connection so far has met the end of its carrier. */
const untilOver = ({ page, destination }: World) =>
  page.waitForFunction(
    (count) => (window as any).answers.carriersSeen.ended === count,
    destination.accepted.length,
  )

const readAnswer = (page: Page, seed: number): Promise<Answer> =>
  page.evaluate((seed) => {
    const { now, read } = (window as any).answers
    return read(now, seed)
  }, seed)

/** Runs `round` again and again, then checks every answer and that nothing is left. */
async function rounds(
  context: { evidence(key: string, value: unknown): void },
  world: World,
  expected: Answer,
  round: () => Promise<Answer>,
): Promise<void> {
  const answers: Answer[] = []
  for (let count = 0; count < ROUNDS; count++) {
    answers.push(await round())
    await world.page.evaluate(() => (window as any).answers.now.writer.close().catch(() => {}))
    await world.server.until((now) => now.flows.length === 0)
  }
  context.evidence("answers", answers)
  expect(answers).toEqual(Array.from({ length: ROUNDS }, () => expected))
  await world.page.evaluate(() => (window as any).answers.relay.close())
  await expectClean(world.server, [world.destination])
  await world.server.stop()
}

for (const carrier of carriers)
  for (const end of ["reset", "close"] as const)
    row(
      `g1.client.answer-in-flight-${end}-${carrier}`,
      `published client forced to ${carrier}: the target's ${end} overtakes an answer still on its way`,
      async (context) => {
        const net = await world(carrier, SHORT)
        const { page, server, path } = net
        context.carrier(carrier)
        await rounds(context, net, { bytes: SHORT, mismatch: -1, end: ends[end] }, async () => {
          const connection = await ask(net)
          // What the relay sends from here on is lost until its connection to the target is over.
          // WebSocket has no such path, because TCP keeps the order itself. There the program reads
          // once its client has met the end.
          const restore = path?.loseFromServer()
          await sendByte(page)
          await server.until((now) => now.flows[0]?.payloadHandedToCarrier === SHORT)
          endTarget(connection, end)
          if (end === "reset") await server.until((now) => now.flows.length === 0)
          restore?.()
          if (!path && end === "reset") await untilOver(net)
          return readAnswer(page, net.seed)
        })
      },
      ROW_MS,
    )

for (const carrier of carriers)
  for (const end of ["reset", "close"] as const)
    row(
      `g1.client.answer-beside-upload-${end}-${carrier}`,
      `published client forced to ${carrier}: an upload meets the target's ${end} before the relay has read the answer`,
      async (context) => {
        const net = await world(carrier, LONG)
        const { page, server } = net
        context.carrier(carrier)
        await rounds(context, net, { bytes: LONG, mismatch: -1, end: ends[end] }, async () => {
          const connection = await ask(net)
          await sendByte(page)
          // The client reads nothing, so the relay stops after one client window. The rest of the
          // answer waits in the relay's socket.
          await server.until((now) => now.flows[0]?.targetReadBytes === WINDOW)
          endTarget(connection, end)
          if (end === "reset") await connection.closed
          const before = connection.bytes
          await sendByte(page)
          // The target has refused the byte, or taken it.
          await server.until(
            ({ flows }) =>
              !flows[0] || flows[0].refusedBytes === 1 || connection.bytes === before + 1,
          )
          return readAnswer(page, net.seed)
        })
      },
      ROW_MS,
    )

for (const carrier of carriers)
  for (const end of ["reset", "close"] as const)
    row(
      `g1.client.answer-unread-${end}-${carrier}`,
      `published client forced to ${carrier}: the target's ${end} arrives before the program reads the answer`,
      async (context) => {
        const net = await world(carrier, SHORT)
        const { page } = net
        context.carrier(carrier)
        await rounds(context, net, { bytes: SHORT, mismatch: -1, end: ends[end] }, async () => {
          const connection = await ask(net)
          await sendByte(page)
          await untilHeld(page, SHORT)
          endTarget(connection, end)
          // After a reset the writer fails once the client knows of the end.
          await page.evaluate((end) => {
            const { writer } = (window as any).answers.now
            return end === "reset" ? writer.closed.catch(() => {}) : writer.close()
          }, end)
          return readAnswer(page, net.seed)
        })
      },
      ROW_MS,
    )

for (const carrier of carriers)
  row(
    `g1.client.answer-end-asked-late-${carrier}`,
    `published client forced to ${carrier}: a program that asks for the end after the connection closed gets end of file`,
    async (context) => {
      const net = await world(carrier, SHORT)
      const { page, server, seed } = net
      context.carrier(carrier)
      await rounds(context, net, { bytes: 0, mismatch: -1, end: "eof" }, async () => {
        const connection = await ask(net)
        await sendByte(page)
        await server.until((now) => now.flows[0]?.targetReadBytes === SHORT)
        endTarget(connection, "close")
        await page.evaluate(
          async ([seed, length]) => {
            const { now, read } = (window as any).answers
            await now.writer.close()
            await read(now, seed, length)
          },
          [seed, SHORT] as const,
        )
        await untilOver(net)
        return readAnswer(page, seed)
      })
    },
    ROW_MS,
  )

for (const carrier of carriers)
  row(
    `g1.client.answer-after-drain-${carrier}`,
    `published client forced to ${carrier}: a half-closed program that looks away for longer than the drain still gets the answer and its end`,
    async (context) => {
      const net = await world(carrier, SHORT)
      const { page, server, destination } = net
      context.carrier(carrier)
      await askAll(page)
      await page.evaluate(async (length) => {
        const { all } = (window as any).answers
        for (const { writer } of all) await writer.close()
        const held = () => all.every((now: any) => now.stream.counters.payloadReceived === length)
        while (!held()) await new Promise((resolve) => setTimeout(resolve, 10))
      }, SHORT)
      for (const connection of destination.accepted) endTarget(connection, "close")
      // Nobody reads, so the relay waits out its drain and ends every connection.
      await server.until((now) => now.activeStreams === 0, 30_000)
      await untilOver(net)
      await readAll(context, net, { bytes: SHORT, mismatch: -1, end: "eof" })
    },
    ROW_MS,
  )

/** Answers that fill the client's window, so no credit is left when the target refuses more. */
const fills = { exact: WINDOW, longer: LONG } as const
for (const carrier of carriers)
  for (const fill of ["exact", "longer"] as const)
    row(
      `g1.client.answer-written-first-${fill}-${carrier}`,
      `published client forced to ${carrier}: a program that writes its whole upload before it reads fails and gets the first window of its answer`,
      async (context) => {
        const net = await world(carrier, fills[fill])
        const { page, server, destination } = net
        context.carrier(carrier)
        await askAll(page)
        await server.until(
          ({ flows }) =>
            flows.length === ROUNDS && flows.every((flow) => flow.targetReadBytes === WINDOW),
        )
        for (const connection of destination.accepted) endTarget(connection, "reset")
        await Promise.all(destination.accepted.map((connection) => connection.closed))
        const failures = await page.evaluate((length) => {
          const upload = new Uint8Array(length)
          const { all } = (window as any).answers
          return Promise.all(
            all.map(({ writer }: any) => writer.write(upload).catch((error: any) => error.code)),
          )
        }, UPLOAD)
        expect(failures).toEqual(Array.from({ length: ROUNDS }, () => "ECONNRESET"))
        await readAll(context, net, { bytes: WINDOW, mismatch: -1, end: "ECONNRESET" })
      },
      ROW_MS,
    )
