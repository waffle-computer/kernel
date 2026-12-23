/** Another computer for tests. What it does depends on the port, as in guests/outside.c. */
import { type NetConnect, NetConnectError, type NetOutboundStream } from "../../packages/waffle/browser/net/outbound.ts"

export const FAR_HOST = "192.0.2.7"
export const FAR_PORT = 7000
/** Main's relay goes to names. An address is only taken with a name that has it. */
export const FAR_NAME = "far.test"
/** What the answers of a name server would do: the programs know the address, the relay gets the name. */
export const byName = (connect: NetConnect): NetConnect => ({ port }, signal) => connect({ host: FAR_NAME, port }, signal)
enum Role {
  ECHO = 0,
  CLOSED = 1,
  FLOOD = 2,
  RESET = 3,
  SLOW = 4,
  SILENT = 5,
}
const FLOOD_BYTES = 1_000_000
const CHUNK = 60_000
const SLOW_MS = 60
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const letter = (at: number): number => at * 7 + (at >> 8)

export class Far {
  /** What has happened to its connections, in order. */
  readonly noted: string[] = []
  /** Ends every silent connection. */
  private readonly breaks: (() => void)[] = []
  /** Whether a silent port is connected. Otherwise nobody answers at all. */
  constructor(private readonly isSilentOpen = false) {}

  readonly connect: NetConnect = async ({ host, port }, signal) => {
    if (host !== FAR_HOST) throw new NetConnectError("EHOSTUNREACH", host)
    const role: Role = port - FAR_PORT
    signal.addEventListener("abort", () => this.noted.push(`${Role[role]} ended`))
    if (role === Role.CLOSED) throw new NetConnectError("ECONNREFUSED", host)
    if (role === Role.SLOW) await sleep(SLOW_MS)
    if (role === Role.SILENT && !this.isSilentOpen) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error)))
    return { ...this.stream(role), remote: { address: host, port, family: "IPv4" } }
  }
  /** The line is cut. */
  break(): void {
    for (const cut of this.breaks.splice(0)) cut()
  }
  private stream(role: Role): Pick<NetOutboundStream, "readable" | "writable"> {
    if (role === Role.ECHO || role === Role.SLOW) {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
      return { readable, writable }
    }
    const writable = new WritableStream<Uint8Array>()
    if (role === Role.FLOOD) return { writable, readable: flood() }
    const readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (role === Role.RESET) controller.enqueue(new Uint8Array(10))
        this.breaks.push(() => controller.error(new Error("the line was cut")))
      },
      pull: (controller) => (role === Role.RESET ? sleep(1).then(() => controller.error(new Error("reset"))) : undefined),
    }, { highWaterMark: 0 })
    return { writable, readable }
  }
}
function flood(): ReadableStream<Uint8Array> {
  let at = 0
  return new ReadableStream({
    pull(controller) {
      const from = at
      at = Math.min(FLOOD_BYTES, from + CHUNK)
      controller.enqueue(Uint8Array.from({ length: at - from }, (_, i) => letter(from + i)))
      if (at === FLOOD_BYTES) controller.close()
    },
  }, { highWaterMark: 0 })
}
