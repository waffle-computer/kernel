/** Main's relay server as a process of this machine, and other processes' ports that stand for another computer. */
import { createServer } from "node:net"
import { FAR_NAME, FAR_PORT } from "./far.ts"

const ROLES = { echo: 0, closed: 1, flood: 2, reset: 3, silent: 5 } as const
/** Answers requests with so many megabytes. */
export const LOAD_PORT = 80
const RESET_MS = 20
export const MEGABYTE = 1 << 20

/** The other computer. */
function farServers(megabytes: number): Record<number, number> {
  const flood = Uint8Array.from({ length: 1_000_000 }, (_, at) => at * 7 + (at >> 8))
  /** Sends the rest whenever there is room. */
  const pour = (socket: Bun.Socket<{ left: Uint8Array }>): void => {
    socket.data.left = socket.data.left.subarray(socket.write(socket.data.left))
    if (socket.data.left.length === 0) socket.end()
  }
  const listen = (open: (socket: Bun.Socket<{ left: Uint8Array }>) => void): number =>
    Bun.listen<{ left: Uint8Array }>({ hostname: "127.0.0.1", port: 0, socket: { open, data() {}, drain: (socket) => (socket.data.left.length > 0 ? pour(socket) : undefined) } }).port
  const echo = createServer({ allowHalfOpen: true }, (socket) => void socket.on("error", () => {}).pipe(socket)).listen(0, "127.0.0.1")
  const closed = createServer().listen(0, "127.0.0.1")
  const closedPort = (closed.address() as { port: number }).port
  closed.close()
  return {
    [FAR_PORT + ROLES.echo]: (echo.address() as { port: number }).port,
    [FAR_PORT + ROLES.closed]: closedPort,
    [FAR_PORT + ROLES.flood]: listen((socket) => {
      socket.data = { left: flood }
      pour(socket)
    }),
    [FAR_PORT + ROLES.reset]: listen((socket) => {
      socket.data = { left: new Uint8Array(0) }
      socket.write(new Uint8Array(10))
      setTimeout(() => socket.terminate(), RESET_MS)
    }),
    [FAR_PORT + ROLES.silent]: listen((socket) => void (socket.data = { left: new Uint8Array(0) })),
    [LOAD_PORT]: Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(new Uint8Array(megabytes * MEGABYTE)) }).port!,
  }
}
/** Starts the relay, and answers where it is and what lets a page use it. */
export async function startRelay(relay: string, origins: readonly string[], megabytes: number): Promise<{ endpoint: string; token: string; stop(): void }> {
  const targets = Object.entries(farServers(megabytes)).flatMap(([port, real]) => ["--destination", `${FAR_NAME},${port},127.0.0.1,${real}`])
  const child = Bun.spawn([relay, "serve", "--dev", "--port", "0", ...origins.flatMap((origin) => ["--origin", origin]), ...targets], { stdout: "pipe", stderr: "pipe" })
  let port: number | undefined
  let token: string | undefined
  const decoder = new TextDecoder()
  const read = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    let text = ""
    for await (const bytes of stream) {
      text += decoder.decode(bytes, { stream: true })
      port ??= Number(/"port":(\d+)/.exec(text)?.[1] ?? /127\.0\.0\.1:(\d+)/.exec(text)?.[1]) || undefined
      token ??= /guest state\.\n(\S+)\n/.exec(text)?.[1]
    }
  }
  void read(child.stdout)
  void read(child.stderr)
  for (let tries = 0; (!port || !token) && tries < 500; tries++) await Bun.sleep(10)
  if (!port || !token) throw new Error("the relay did not start")
  return { endpoint: `http://127.0.0.1:${port}/`, token, stop: () => child.kill("SIGKILL") }
}
