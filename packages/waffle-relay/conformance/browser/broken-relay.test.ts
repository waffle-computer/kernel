// The published client in a browser against a relay that breaks the protocol, which the server
// under test never does, so these rows play that relay. Only a browser shows whether the client
// gets rid of its socket then: a page may close a WebSocket with 1000 or 3000 to 4999 alone.
import { afterAll, expect } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { scratchRoot } from "../launcher.ts"
import { onTeardown, row } from "../support/rows.ts"
import { closeBrowser, wtPage } from "../support/webtransport.ts"

const NORMAL_CLOSE = 1000
/** The client's close for a message it cannot accept. */
const PROTOCOL_CLOSE = 4003
const ACCEPTED = JSON.stringify({ v: 1, ok: true })
/** From 8.8.8.8, port 7. */
const EMPTY_DATAGRAM = Uint8Array.of(0, 4, 0, 7, 8, 8, 8, 8)

afterAll(async () => {
  await closeBrowser()
})

/** Answers each client's open with `answer` and everything after it with an empty datagram. */
function playedRelay(answer: string) {
  const closed = Promise.withResolvers<number>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, own) =>
      own.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      message: (ws, data) => void ws.send(typeof data === "string" ? answer : EMPTY_DATAGRAM),
      close: (_, code) => closed.resolve(code),
    },
  })
  onTeardown(() => server.stop(true))
  return { endpoint: server.url.href, closed: closed.promise }
}

/** A page serving the client bundle at /client.js. */
async function clientPage() {
  const outdir = mkdtempSync(join(scratchRoot(), "relay-client-"))
  onTeardown(() => rmSync(outdir, { recursive: true, force: true }))
  const entry = resolve(import.meta.dirname, "../../src/tcp-client.ts")
  await Bun.build({ entrypoints: [entry], target: "browser", outdir })
  const { page } = await wtPage({ files: { "/client.js": join(outdir, "tcp-client.js") } })
  const uncaught: string[] = []
  page.on("pageerror", (error) => uncaught.push(error.message))
  return { page, uncaught }
}

row(
  "g1.client.broken-answer-websocket",
  "published client: an answer that is not the relay's ends the connect and its socket",
  async (context) => {
    context.carrier("websocket")
    const relay = playedRelay("<!doctype html>")
    const { page, uncaught } = await clientPage()
    const outcome = await page.evaluate(async (endpoint) => {
      const path = "/client.js"
      const { createRelayConnect }: typeof import("../../src/tcp-client.ts") = await import(path)
      const client = createRelayConnect({
        endpoint,
        getToken: () => "fixture",
        carriers: ["websocket"],
      })
      const target = { host: "db.example", port: 5432 }
      const outcome = await client.connect(target, new AbortController().signal).then(
        () => "open",
        (error) => error.code,
      )
      await client.close()
      return outcome
    }, relay.endpoint)
    expect({ outcome, uncaught }).toEqual({ outcome: "ENETUNREACH", uncaught: [] })
    expect(await relay.closed).toBe(PROTOCOL_CLOSE)
  },
)

const handlers = [
  { name: "returns", throws: false, outcome: "closed", code: NORMAL_CLOSE },
  { name: "throws", throws: true, outcome: "ECONNRESET", code: PROTOCOL_CLOSE },
]
for (const { name, throws, outcome, code } of handlers)
  row(
    `g3.client.udp-handler-${name}`,
    `published client: an association whose datagram handler ${name} ends with its socket`,
    async (context) => {
      context.carrier("websocket")
      const relay = playedRelay(ACCEPTED)
      const { page, uncaught } = await clientPage()
      const seen = await page.evaluate(
        async ({ endpoint, throws }) => {
          const path = "/client.js"
          const { createRelayConnect }: typeof import("../../src/tcp-client.ts") = await import(
            path
          )
          const client = createRelayConnect({ endpoint, getToken: () => "fixture" })
          const association = await client.datagram.open(4, new AbortController().signal)
          association.onDatagram(() => {
            if (throws) throw new Error("the program fails")
            association.close()
          })
          association.trySend({ host: "8.8.8.8", port: 7 }, new Uint8Array(0))
          const failure = await association.closed
          await client.close()
          return failure?.code ?? "closed"
        },
        { endpoint: relay.endpoint, throws },
      )
      expect({ seen, uncaught }).toEqual({ seen: outcome, uncaught: [] })
      expect(await relay.closed).toBe(code)
    },
  )
