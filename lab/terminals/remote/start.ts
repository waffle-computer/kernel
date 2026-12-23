/** Starts the other computer and main's relay in front of it, both as processes of this machine. */
import { mint } from "../../../packages/waffle-relay/conformance/support/token.ts"
import { launch } from "../../../packages/waffle-relay/conformance/launcher.ts"
import type { Held } from "../held.ts"
import { FAR_NAMES, FarPort } from "./names.ts"

/** Main's own limits are for one person at a prompt. A test makes more connections in a minute. */
const LIMITS = { maxConnections: 512, maxConnectionsPerSubject: 512, attemptsPerMinute: 100_000 }
export interface Remote extends Held {
  /** How many milliseconds git has worked there since the last time somebody asked. */
  served(): number
  stop(): Promise<void>
}
/** Only pages of these `origins` may use the relay. Its binary is in WAFFLE_RELAY_SERVER_BIN. */
export async function startRemote(origins: readonly string[], repositories: string): Promise<Remote> {
  const server = Bun.spawn(["bun", `${import.meta.dir}/server.ts`, repositories], { stdout: "pipe", stderr: "inherit" })
  const reader = server.stdout.getReader()
  const { value } = await reader.read()
  if (!value) throw new Error("the other computer did not start. Is this the network of the test?")
  const { names } = JSON.parse(new TextDecoder().decode(value)) as { names: number }
  let servedMs = 0
  const listen = async (): Promise<void> => {
    for (let next = await reader.read(); !next.done; next = await reader.read())
      for (const line of new TextDecoder().decode(next.value).trim().split("\n")) servedMs += (JSON.parse(line) as { served: number }).served
  }
  void listen()
  const relay = await launch({
    origins,
    limits: LIMITS,
    nameservers: [{ host: "127.0.0.1", port: names }],
    destinations: Object.values(FAR_NAMES).flatMap((host) => [FarPort.Web, FarPort.Echo].map((port) => ({ host, port }))),
  })
  return {
    endpoint: relay.endpoint,
    token: mint(relay.secret, { sub: "test" }),
    served() {
      const ms = Math.round(servedMs)
      servedMs = 0
      return ms
    },
    async stop() {
      server.kill("SIGKILL")
      await relay.stop("SIGKILL").catch(() => {})
    },
  }
}
