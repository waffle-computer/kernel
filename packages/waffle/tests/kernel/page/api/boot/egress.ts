/** Outbound connections from PID 1 and the programs it leaves running. */
import { NetConnectError, type NetConnect } from "../../../../../browser/net/outbound.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { DASH, ENV, type PageCase, textOf } from "../case.ts"
import { leftBy, withRuntime } from "../life/tools.ts"
import { Names } from "../network/names.ts"
import { Looking, type } from "../terminals/looking.ts"
import { FIRST, outputOf } from "./tools.ts"

const HOST = "203.0.113.7"
const DENIED = "203.0.113.8"
const PORT = 443
const WAYS = "/usr/bin/ways"
const REFUSED = ["to", String(PORT), DENIED]
const echo: NetConnect = async ({ host, port }) => {
  if (host !== HOST || port !== PORT) throw new NetConnectError("EACCES", "not allowed")
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  return { readable, writable, remote: { address: host, port, family: "IPv4" } }
}

/** PID 1 waits for the middle shell to exit before releasing its child. Only the adopted child prints. */
function orphan(command: string): string[] {
  const child = `while ! test -e /tmp/go; do sleep 0.01; done; exec ${command}`
  return ["-c", `${DASH} -c '(${child}) &' && : >/tmp/go; read done`]
}

/** The program sends a byte, then waits for a reply until the system ends. */
export class WaitingPeer {
  readonly sent = Promise.withResolvers<string>()
  signal: AbortSignal | undefined
  readonly connect: NetConnect = async ({ host, port }, signal) => {
    this.signal = signal
    const writable = new WritableStream<Uint8Array>({
      write: (bytes) => this.sent.resolve(textOf(bytes)),
    })
    const readable = new ReadableStream<Uint8Array>()
    return { readable, writable, remote: { address: host, port, family: "IPv4" } }
  }
}

const PROMPT = "$ "
/** first forks a child that starts its own session and execs the shell. */
async function connected(runtime: Runtime) {
  const peer = new WaitingPeer()
  const system = await runtime.boot(FIRST, {
    args: ["shell"],
    env: { ...ENV, PS1: PROMPT },
    networkEgress: peer,
  })
  await new Looking(system.console).until(PROMPT)
  type(system.console, "exec crew session\n")
  const byte = await Promise.race([peer.sent.promise, system.result])
  const open = peer.signal?.aborted === false
  await runtime.dispose()
  return [byte, open, peer.signal?.aborted]
}

export const egressCases: readonly PageCase[] = [
  {
    name: "networkEgress lets an adopted grandchild look up a name and exchange bytes after exec",
    right: [`far.test: 1, the last is ${HOST}`, "names: right", true],
    async got({ runtime }) {
      const names = new Names({ "far.test": { A: [HOST] } })
      const networkEgress = { connect: echo, resolve: names.way.resolve! }
      const args = orphan(`names reach far.test ${PORT}`)
      const starting = runtime.boot(DASH, { args, env: ENV, networkEgress })
      networkEgress.connect = async () => {
        throw new Error("changed")
      }
      networkEgress.resolve = new Names({}).way.resolve!
      const system = await starting
      const screen = new Looking(system.console)
      const lines = [await screen.until("\r\n"), await screen.until("\r\n")]
      await system.forceStop()
      return [...lines, names.about("far.test").length > 0]
    },
  },
  {
    name: "networkEgress refuses an adopted grandchild with the same error as spawn",
    right: Array(2).fill(`${DENIED}: Permission denied`),
    async got({ runtime }) {
      const networkEgress = { connect: echo }
      const command = runtime.spawn(WAYS, REFUSED, { networkEgress })
      const line = textOf((await command.result).stdout.bytes).trim()
      await runtime.dispose()
      return withRuntime({}, async (next) => {
        const args = orphan(`${WAYS} ${REFUSED.join(" ")}`)
        const system = await next.boot(DASH, { args, env: ENV, networkEgress })
        const answer = await new Looking(system.console).until("\r\n")
        await system.forceStop()
        return [line, answer]
      })
    },
  },
  {
    name: "networkEgress belongs to one boot and the next has no access by default",
    right: [`${HOST}: connected\r\n`, `${HOST}: Network unreachable\r\n`],
    async got({ runtime }) {
      const args = ["to", String(PORT), HOST]
      const first = await runtime.boot(WAYS, { args, networkEgress: { connect: echo } })
      const before = await outputOf(first.console)
      await runtime.dispose()
      return withRuntime({}, async (next) => {
        const second = await next.boot(WAYS, { args })
        return [before, await outputOf(second.console)]
      })
    },
  },
  {
    name: "invalid networkEgress rejects before boot claims the runtime",
    right: [true, true, true, true, "init-exited"],
    async got({ runtime }) {
      const errors: boolean[] = []
      for (const wrong of [null, 5, { connect: "x" }, { resolve: {} }]) {
        const networkEgress = wrong as never
        const started = runtime.boot(DASH, { args: ["-c", "exit"], networkEgress })
        const error = await started.catch((reason: unknown) => reason)
        errors.push(error instanceof TypeError)
      }
      const system = await runtime.boot(DASH, { args: ["-c", "exit"] })
      return [...errors, (await system.result).kind]
    },
  },
  {
    name: "networkEgress closes an open connection in another session when the runtime ends",
    right: [["x", true, true], {}],
    async got(place) {
      await place.runtime.dispose()
      let result: unknown
      const left = await leftBy(async () => {
        result = await withRuntime({}, connected)
      })
      return [result, left]
    },
  },
]
