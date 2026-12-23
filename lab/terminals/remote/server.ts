/**
 * Another computer, as a process of its own: a name server, a web server with git repositories, and an echo.
 * Runs in a network where `FAR_ADDRESS` belongs to this machine and that nothing can leave. Usage: server.ts REPOSITORIES
 */
import { createSocket } from "node:dgram"
import { createServer } from "node:net"
import { answer, type Table } from "../../../packages/waffle-relay/conformance/lab/dns.ts"
import { FAR_ADDRESS, FAR_NAMES, FarPort, LISTED_ADDRESSES } from "./names.ts"

const [repositories] = process.argv.slice(2) as [string]
/** Longer than the name server in the page waits. */
const SLOW_MS = 6000
const table: Table = {
  [FAR_NAMES.server]: { A: [FAR_ADDRESS] },
  [FAR_NAMES.private]: { A: ["10.0.0.1"] },
  [FAR_NAMES.slow]: { A: { delay: SLOW_MS, addresses: [FAR_ADDRESS] }, AAAA: { delay: SLOW_MS, addresses: [] } },
  [FAR_NAMES.many]: { A: Array.from({ length: LISTED_ADDRESSES }, (_, i) => `11.250.2.${i + 1}`) },
}
/** The most that a datagram has here, as in the first name servers. Whoever wants more asks over a stream. */
const DATAGRAM_BYTES = 512
const HEAD_BYTES = 12
const TRUNCATED = 0x02
/** Only that there is more. */
function shortened(message: Buffer, question: Buffer): Buffer {
  const short = Buffer.concat([message.subarray(0, HEAD_BYTES), question.subarray(HEAD_BYTES)])
  short.writeUInt8(short.readUInt8(2) | TRUNCATED, 2)
  short.writeUInt16BE(0, 6)
  return short
}
const names = createSocket("udp4")
names.on("message", (question, { port, address }) => {
  const reply = answer(table, question)
  if (!reply) return
  const message = reply.message.length > DATAGRAM_BYTES ? shortened(reply.message, question) : reply.message
  setTimeout(() => names.send(message, port, address), reply.delay)
})
await new Promise<void>((resolve) => names.bind(0, "127.0.0.1", resolve))
/** One question for each stream, which comes whole. */
const streams = createServer((socket) => void socket.on("error", () => {}).once("data", (bytes: Buffer) => {
  const message = answer(table, bytes.subarray(2))?.message ?? Buffer.alloc(0)
  const length = Buffer.alloc(2)
  length.writeUInt16BE(message.length)
  socket.end(Buffer.concat([length, message]))
}))
await new Promise<void>((resolve) => streams.listen(names.address().port, "127.0.0.1", resolve))

createServer({ allowHalfOpen: true }, (socket) => void socket.on("error", () => {}).pipe(socket)).listen(FarPort.Echo, FAR_ADDRESS)

/** The bytes at `from` of a file that is the same each time. */
const PATTERN = Uint8Array.from({ length: 1 << 20 }, (_, at) => at * 7 + (at >> 8))
const patterned = (bytes: number): Blob => new Blob(Array.from({ length: Math.ceil(bytes / PATTERN.length) }, () => PATTERN)).slice(0, bytes)
const HEAD_END = "\r\n\r\n"

/** Git's own server program, as any web server runs it. */
async function repository(request: Request, { pathname, search }: URL): Promise<Response> {
  const from = performance.now()
  const { headers, method, body } = request
  const child = Bun.spawn(["git", "http-backend"], {
    env: {
      PATH: process.env.PATH, GIT_PROJECT_ROOT: repositories, GIT_HTTP_EXPORT_ALL: "1", GIT_CONFIG_GLOBAL: "/dev/null", REMOTE_USER: "test", REMOTE_ADDR: FAR_ADDRESS,
      REQUEST_METHOD: method, PATH_INFO: pathname, QUERY_STRING: search.slice(1), CONTENT_TYPE: headers.get("content-type") ?? "",
      HTTP_CONTENT_ENCODING: headers.get("content-encoding") ?? "", GIT_PROTOCOL: headers.get("git-protocol") ?? "",
    },
    stdin: body ? new Response(body) : "ignore",
    stderr: "inherit",
  })
  const reader = child.stdout.getReader()
  let read = Buffer.alloc(0)
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return new Response("git said nothing", { status: 500 })
    read = Buffer.concat([read, value])
    if (read.includes(HEAD_END)) break
  }
  const end = read.indexOf(HEAD_END)
  const said = new Headers(read.toString("latin1", 0, end).split("\r\n").map((line): [string, string] => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]))
  const status = Number.parseInt(said.get("status") ?? "200")
  said.delete("status")
  const rest = new ReadableStream<Uint8Array>({
    start: (stream) => stream.enqueue(read.subarray(end + HEAD_END.length)),
    async pull(stream) {
      const { done, value } = await reader.read()
      if (!done) return stream.enqueue(value)
      stream.close()
      console.log(JSON.stringify({ served: performance.now() - from }))
    },
    cancel: () => child.kill(),
  })
  return new Response(rest, { status, headers: said })
}
Bun.serve({
  hostname: FAR_ADDRESS,
  port: FarPort.Web,
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const { pathname } = url
    if (pathname.startsWith("/bytes/")) return new Response(patterned(Number(pathname.slice("/bytes/".length))))
    if (pathname === "/echo") return new Response(await request.arrayBuffer())
    if (pathname === "/moved") return Response.redirect("/bytes/10")
    if (pathname.includes(".git/")) return repository(request, url)
    return new Response("nothing here\n", { status: 404 })
  },
})
console.log(JSON.stringify({ names: names.address().port }))
