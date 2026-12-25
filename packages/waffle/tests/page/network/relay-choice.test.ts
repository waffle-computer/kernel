/** A page that wants only WebSocket connections to its relay: the client tries nothing else, not even to ask. */
import { expect, test } from "bun:test"
import { createRelayConnect } from "../../../../waffle-relay/src/tcp-client.ts"
import type { ClientWebSocket } from "../../../../waffle-relay/src/tcp-websocket.ts"

const REMOTE = { address: "198.51.100.7", family: "IPv4", port: 443 } as const
const WINDOW = 65_536
const TARGET = { host: REMOTE.address, port: REMOTE.port }

for (const doesAnswer of [true, false])
  test(`a client that is told to use WebSocket uses that alone, also when it ${doesAnswer ? "works" : "fails"}`, async () => {
    const tried: string[] = []
    const webSocket = (): ClientWebSocket => {
      tried.push("websocket")
      let events: Parameters<ClientWebSocket["listen"]>[0]
      return {
        bufferedAmount: 0,
        listen(given) {
          events = given
          queueMicrotask(() => (doesAnswer ? given.open() : given.close(1006)))
          return () => {}
        },
        send(message) {
          if (typeof message !== "string") return
          const answer = JSON.stringify({ v: 1, ok: true, remote: REMOTE, window: WINDOW })
          queueMicrotask(() => events.message(answer))
        },
        close: (code) => queueMicrotask(() => events.close(code)),
      }
    }
    const relay = createRelayConnect({
      carriers: ["websocket"],
      endpoint: "https://relay.example/",
      getToken: () => "a token",
      webSocket,
      webTransport: () => {
        tried.push("webtransport")
        throw new Error("not wanted")
      },
      fetch: Object.assign(async () => (tried.push("fetch"), Response.json({ v: 1 })), {
        preconnect: () => {},
      }),
    })
    const outcome = await relay.connect(TARGET, new AbortController().signal).then(
      ({ remote }) => remote,
      () => "failed",
    )
    expect(outcome).toEqual(doesAnswer ? REMOTE : "failed")
    expect(tried).toEqual(["websocket"])
    await relay.close()
  })
