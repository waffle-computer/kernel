// An installed app that gives a guest DNS and UDP through the published network types. The packed
// archive check compiles this file against the installed package, then runs it with Node.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createRuntime } from "@waffle-os/runtime"
import { nodeWorkers } from "@waffle-os/runtime/adapter/node"
import type {
  NetConnectError,
  NetDatagramAssociation,
  NetDatagramEgress,
  NetDatagramTarget,
  NetResolve,
} from "@waffle-os/runtime/adapter/net"

const PATH = "/bin/network-guest"
const PEER = "198.51.100.7"
const RESPONSE_FLAGS = [0x81, 0x80] as const

/** An empty successful answer to `query`: its own ID and question with the response flags set. */
const resolve: NetResolve = async (query) => {
  queries.push(query.slice())
  const response = query.slice()
  response.set(RESPONSE_FLAGS, 2)
  return response
}

/** Sends every datagram back to the guest from the address it was sent to. */
class Echo implements NetDatagramAssociation {
  private receive: Parameters<NetDatagramAssociation["onDatagram"]>[0] | undefined
  private readonly ending = Promise.withResolvers<NetConnectError | undefined>()
  readonly closed = this.ending.promise

  trySend(target: NetDatagramTarget, bytes: Uint8Array): boolean {
    sent.push({ host: target.host, port: target.port, text: new TextDecoder().decode(bytes) })
    const reply = bytes.toReversed()
    const from = { address: target.host, port: target.port, family: "IPv4" as const }
    queueMicrotask(() => this.receive?.(from, reply))
    return true
  }

  async writable(): Promise<void> {}

  onDatagram(handler: Parameters<NetDatagramAssociation["onDatagram"]>[0]): void {
    this.receive = handler
  }

  close(): void {
    this.ending.resolve(undefined)
  }
}

const queries: Uint8Array[] = []
const sent: { host: string; port: number; text: string }[] = []
const datagram: NetDatagramEgress = { open: async () => new Echo() }

const source = new Uint8Array(await readFile(new URL("./network-guest.wasm", import.meta.url)))
const workers = nodeWorkers()
const runtime = createRuntime({ filesystem: { storage: "memory" }, workers })
try {
  runtime.registerAdapter("network-guest", (context, service) =>
    service.launchWorker(context, {
      worker: workers.preview1,
      networkEgress: { resolve, datagram },
      request: { module: context.module, args: context.request.argv, env: context.request.env },
    }),
  )
  runtime.registerProgram(PATH, { adapter: "network-guest", source })
  await runtime.filesystem.writeFile(PATH, source, { mode: 0o755 })
  const { exit } = await runtime.run(PATH, [])
  assert.partialDeepStrictEqual(exit, { kind: "exited", code: 0 })
  assert.deepEqual(sent, [{ host: PEER, port: 4000, text: "ping" }])
  assert.equal(queries.length, 1)
} finally {
  await runtime.dispose()
  await workers.exited()
}
