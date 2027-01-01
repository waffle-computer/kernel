// A target takes an upload whole or hears a reset, never a part of it and an ordinary end. Each row
// fills the way to a target that does not read, ends the client's side in one way, and lets the
// target read only after that. The published browser client runs against the server under test.
import { afterAll, expect } from "bun:test"
import type { Page } from "playwright"
import type { RunningServer, ServerSpec } from "../launcher.ts"
import { setup } from "../support/client-page.ts"
import { newSeed, payloadDigest } from "../support/payload.ts"
import { expectClean, row } from "../support/rows.ts"
import {
  digestAfterFin,
  paused,
  sink,
  target,
  type Handler,
  type Target,
} from "../support/targets.ts"
import { closeBrowser, engine } from "../support/webtransport.ts"

const HOST = "relay.conformance.test"
const WINDOW = 65_536
/** More than the relay and both sockets hold, so a target that reads at once takes part of it. */
const LONG = 4 << 20
/**
 * Looks in a row without a change after which the way to the target is full, and the time between
 * them. Linux takes more about 250 ms after the last byte, when the target answers the first probe
 * of its closed window.
 */
const STILL = 20
const LOOK_MS = 50
/**
 * More than the client's own drain and the 30 seconds of silence after which QUIC gives up a
 * connection. That silence can be all the relay hears of a closed Chromium page.
 */
const LEAVE_MS = 60_000
/** More than the client's drain, so the relay's limit ends a rest and not a connection. */
const IDLE_MS = 10_000
const ROW_MS = 120_000

type Carrier = "webtransport" | "websocket"
/** WebKit has no WebTransport in Playwright. */
const carriers: readonly Carrier[] =
  engine === "webkit" ? ["websocket"] : ["webtransport", "websocket"]

interface World {
  readonly seed: number
  readonly page: Page
  readonly close: () => Promise<void>
  readonly server: RunningServer
  readonly destination: Target
}

/** What a target has seen of its connection. */
interface Seen {
  readonly bytes: number
  readonly digest: string | undefined
  readonly end: "fin" | "reset" | "open"
}

afterAll(async () => {
  await closeBrowser()
})

/** A page with one open connection for `carrier` to a target with `handler`. */
async function world(
  carrier: Carrier,
  handler: Handler,
  limits: ServerSpec["limits"] = {},
): Promise<World> {
  const seed = newSeed()
  const destination = await target(handler)
  const { page, server, token } = await setup({
    destinations: [destination.destination(HOST)],
    limits,
    webtransport: carrier === "webtransport",
  })
  await page.page.evaluate(
    async ({ endpoint, token, host, carrier, windowBytes, seed }) => {
      const script = "/client.js"
      const { createRelayConnect }: typeof import("../../src/tcp-client.ts") = await import(script)
      const relay = createRelayConnect({
        endpoint,
        getToken: () => token,
        carriers: [carrier],
        windowBytes,
      })
      const program = new AbortController()
      const stream = await relay.connect({ host, port: 9000 }, program.signal)
      const writer = stream.writable.getWriter()
      writer.closed.catch(() => {})
      let sent = 0
      const write = async (length: number) => {
        const bytes = (window as any).fillPayload(seed, sent, new Uint8Array(length))
        sent += length
        await writer.write(bytes)
      }
      ;(window as any).upload = {
        relay,
        program,
        stream,
        writer,
        write,
        /** Writes what the relay has room for. Returns how much was written since the start. */
        async writeCredit() {
          while (stream.counters.sendCredit > 0) await write(stream.counters.sendCredit)
          return sent
        },
      }
    },
    { endpoint: server.endpoint, token, host: HOST, carrier, windowBytes: WINDOW, seed },
  )
  await destination.waitAccepted(1)
  return { seed, page: page.page, close: () => page.close(), server, destination }
}

/**
 * Uploads until the target's socket, the relay's socket and the relay are full. Each look is an
 * answer of the relay, so a relay that has no time to run is not taken for a full one.
 */
async function fill({ page, server }: World): Promise<number> {
  let sent = 0
  for (let still = 0; still < STILL; still++) {
    const now = await page.evaluate(() => (window as any).upload.writeCredit() as Promise<number>)
    const { flows } = await server.diagnostics()
    if (now !== sent || !flows[0]?.toTargetBytes) still = 0
    sent = now
    await Bun.sleep(LOOK_MS)
  }
  return sent
}

/**
 * The program closes its connection and ends. The page then gives up the whole client. Returns how
 * much of the upload the relay still holds.
 */
async function leave({ page, server }: World): Promise<number> {
  await page.evaluate(async () => {
    const { relay, writer, stream } = (window as any).upload
    await writer.close()
    await stream.readable.cancel().catch(() => {})
    await relay.close()
  })
  const { flows } = await server.until(
    (now) => now.activeSessions + now.activeLeases === 0,
    LEAVE_MS,
    "client gone",
  )
  return flows[0]?.toTargetBytes ?? 0
}

/**
 * What the kernel does for a program that exits behind its close: it cancels the reads and aborts
 * the connection at once. The page keeps the client for the next program. Returns how much of the
 * upload the relay still holds.
 */
async function exit({ page, server }: World): Promise<number> {
  await page.evaluate(async () => {
    const { writer, stream, program } = (window as any).upload
    await writer.close()
    const cancelled = stream.readable.cancel().catch(() => {})
    program.abort()
    await cancelled
  })
  const { flows } = await server.diagnostics()
  return flows[0]?.toTargetBytes ?? 0
}

function seen({ accepted }: Target): Seen {
  const { bytes, digest, eof, reset } = accepted[0]!
  if (reset) return { bytes, digest, end: "reset" }
  return { bytes, digest, end: eof ? "fin" : "open" }
}

const whole = ({ seed }: World, bytes: number): Seen => ({
  bytes,
  digest: payloadDigest(seed, bytes),
  end: "fin",
})

interface Break {
  readonly title: string
  readonly limits?: ServerSpec["limits"]
  /**
   * Ends the upload, and comes back once it is over. Behind the program's FIN it returns what the
   * relay held until then.
   */
  how(net: World): Promise<number | void>
}

/** What ends an upload before the target has all of it. */
const breaks: Readonly<Record<string, Break>> = {
  aborted: {
    title: "a program that breaks off before its end",
    async how({ page, server }) {
      await page.evaluate(() => (window as any).upload.program.abort())
      await server.until((now) => now.activeStreams === 0)
      await page.evaluate(() => (window as any).upload.relay.close())
    },
  },
  "page-gone": {
    title: "a page that closes before the upload's end",
    async how({ close, server }) {
      await close()
      await server.until((now) => now.activeStreams === 0, LEAVE_MS)
    },
  },
  "relay-stops": {
    title: "a relay that stops with a rest of the upload",
    async how(net) {
      const rest = await leave(net)
      await net.server.stop()
      return rest
    },
  },
  idle: {
    title: "a target that takes nothing of the rest for the idle limit",
    limits: { idleTimeoutMs: IDLE_MS },
    async how(net) {
      const rest = await leave(net)
      await net.server.until((now) => now.activeStreams === 0, LEAVE_MS)
      return rest
    },
  },
}

const ends = [
  { end: leave, name: "", program: "a program that waits for its close" },
  { end: exit, name: "-exit", program: "a program that exits behind its close" },
]

for (const carrier of carriers) {
  const client = `published client forced to ${carrier}`

  for (const { end, name, program } of ends) {
    row(
      `g1.client.upload-read-late${name}-${carrier}`,
      `${client}: a target that reads only after ${program} is gone gets the whole upload and its end`,
      async (context) => {
        const handler = paused()
        const net = await world(carrier, handler)
        context.carrier(carrier)
        const sent = await fill(net)
        const rest = await end(net)
        handler.resume()
        await net.destination.settled(1)
        context.evidence("target", seen(net.destination))
        expect(seen(net.destination)).toEqual(whole(net, sent))
        expect(rest).toBeGreaterThan(0)
        await net.page.evaluate(() => (window as any).upload.relay.close())
        await expectClean(net.server, [net.destination])
        await net.server.stop()
      },
      ROW_MS,
    )

    row(
      `g1.client.upload-read-at-once${name}-${carrier}`,
      `${client}: a target that reads at once gets the whole upload of ${program} and its end`,
      async (context) => {
        const net = await world(carrier, sink)
        context.carrier(carrier)
        await net.page.evaluate((length) => (window as any).upload.write(length), LONG)
        await end(net)
        await net.destination.settled(1)
        expect(seen(net.destination)).toEqual(whole(net, LONG))
        await net.page.evaluate(() => (window as any).upload.relay.close())
        await expectClean(net.server, [net.destination])
        await net.server.stop()
      },
      ROW_MS,
    )
  }

  row(
    `g1.client.upload-answered-${carrier}`,
    `${client}: a target that answers after the upload's end is heard`,
    async (context) => {
      const net = await world(carrier, digestAfterFin)
      context.carrier(carrier)
      const answer = await net.page.evaluate(async (length) => {
        const { write, writer, stream } = (window as any).upload
        await write(length)
        await writer.close()
        return new Response(stream.readable).text()
      }, LONG)
      expect(answer).toBe(`${LONG} ${payloadDigest(net.seed, LONG)}\n`)
      await net.page.evaluate(() => (window as any).upload.relay.close())
      await expectClean(net.server, [net.destination])
      await net.server.stop()
    },
    ROW_MS,
  )

  for (const [name, { title, limits, how }] of Object.entries(breaks))
    row(
      `g1.client.upload-${name}-${carrier}`,
      `${client}: ${title} gives the target a reset and no ordinary end`,
      async (context) => {
        const handler = paused()
        const net = await world(carrier, handler, limits)
        context.carrier(carrier)
        await fill(net)
        const rest = await how(net)
        handler.resume()
        await net.destination.settled(1)
        const { bytes, end } = seen(net.destination)
        context.evidence("target", { bytes, end, rest })
        expect(end).toBe("reset")
        // A reset behind an ordinary end would be too late.
        expect(net.destination.accepted[0]!.eof).toBe(false)
        if (rest !== undefined) expect(rest).toBeGreaterThan(0)
        if (name === "relay-stops") return
        await expectClean(net.server, [net.destination])
        await net.server.stop()
      },
      ROW_MS,
    )
}
