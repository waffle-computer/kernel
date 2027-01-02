/**
 * A server refuses an upload, and the program still gets its answer: through the kernel, the page, the relay's client, the built
 * relay server and a real connection. Each of them has tests of its own. None of those has all of them together.
 */
import { afterAll, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { launchWith } from "../../waffle-relay/conformance/launcher.ts"
import { binaryLauncher } from "../../waffle-relay/conformance/launchers/native.ts"
import { newSeed, PayloadCheck } from "../../waffle-relay/conformance/support/payload.ts"
import {
  answer,
  type Handler,
  type Target,
  target,
} from "../../waffle-relay/conformance/support/targets.ts"
import { mint } from "../../waffle-relay/conformance/support/token.ts"
import { createNodeWebSocket } from "../../waffle-relay/src/node-websocket.ts"
import { createRelayConnect } from "../../waffle-relay/src/tcp-client.ts"
import { loadImage } from "../kernel/late/system-image.ts"
import { startWithPrograms } from "../kernel/node/machine.ts"
import { createRuntime } from "../kernel/page/api/start.ts"
import { PYTHON } from "./kernel/hosts/programs.ts"
import { pythonModules } from "./kernel/hosts/python.ts"
import { RELEASE } from "./kernel/places.ts"

/** The built relay server. CI has it when a part of this way has changed. Elsewhere `scripts/build-server.ts` of the relay makes it. */
const RELAY = process.env.WAFFLE_RELAY_SERVER_BIN
const PROGRAM = { id: "python", path: "/usr/bin/python", aliases: [] }
/** What the program connects to, and who that is for the relay. */
const ADDRESS = "203.0.113.20"
const SERVER = { host: "upload.test", port: 80 }
/** More than fits into the program's socket and the page, and less than one window of the client, so that the relay can read all of it. */
const ANSWER_BYTES = 200_000
/** Far more than fits into all that is between the program and the server. */
const UPLOAD_BYTES = 8 << 20
const HANG_MS = 30_000
/** Ends all that has started, the last one first, also when a start fails or the test hangs. */
const started = new AsyncDisposableStack()
afterAll(() => started.disposeAsync())

/**
 * It sends everything before it reads. The server takes only the beginning, so this comes to its end only when the page has heard that
 * nobody takes the rest. By then the answer has come, and most of it still waits behind the program's socket.
 */
const UPLOAD = `
import errno, socket, sys

def end_of(work):
    try:
        work()
    except OSError as error:
        return errno.errorcode[error.errno]
    return "right"

def read_all():
    while part := line.recv(65536):
        sys.stdout.buffer.write(part)

with socket.create_connection(("${ADDRESS}", ${SERVER.port})) as line:
    sent = end_of(lambda: line.sendall(bytes(${UPLOAD_BYTES})))
    print("sent:", sent, "read:", end_of(read_all), "again:", end_of(read_all), file=sys.stderr)
`

/** Answers the first bytes, and leaves all that comes behind them in its socket. */
const refusing =
  (seed: number): Handler =>
  (connection) => {
    const { socket } = connection
    socket.once("data", () => socket.pause())
    return answer(seed, ANSWER_BYTES)(connection)
  }

/** A relay that reaches nobody but this server, and its client. */
async function relayTo(destination: Target) {
  const server = await launchWith(
    { destinations: [destination.destination(SERVER.host, SERVER.port)] },
    binaryLauncher(RELAY),
  )
  started.defer(async () => void (await server.stop()))
  const client = createRelayConnect({
    endpoint: server.endpoint,
    getToken: () => mint(server.secret),
    carriers: ["websocket"],
    webSocket: createNodeWebSocket(server.origin),
  })
  started.defer(() => client.close())
  return { server, client }
}

/** A runtime with Python. */
async function withPython() {
  const bytesOf = async (name: string) => new Uint8Array(await readFile(join(RELEASE, name)))
  const image = () => loadImage([PROGRAM], (id) => bytesOf(`${id}.wasm`))
  const start = startWithPrograms(async () => ({ rows: [PROGRAM], image: await image() }))
  const runtime = createRuntime({}, start)
  started.defer(() => runtime.dispose())
  const { filesystem } = runtime
  const modules = await pythonModules(await bytesOf(PYTHON))
  for (const folder of new Set(modules.map(([path]) => dirname(path))))
    await filesystem.mkdirp(folder)
  await Promise.all(modules.map(([path, bytes]) => filesystem.writeFile(path, bytes)))
  return runtime
}

test.skipIf(RELEASE === "" || !RELAY)(
  "a program whose upload is refused gets the whole answer through the relay, then hears of the reset once",
  async () => {
    const seed = newSeed()
    const destination = await target(refusing(seed))
    started.defer(() => destination.close())
    const { server, client } = await relayTo(destination)
    const runtime = await withPython()
    const got = new PayloadCheck(seed)
    const ran = runtime.run(PROGRAM.path, ["-c", UPLOAD], {
      networkEgress: { connect: (_, signal) => client.connect(SERVER, signal) },
      // What `run` keeps of it has a limit.
      stdout: { onChunk: (bytes) => void got.push(bytes) },
      deadlineMs: HANG_MS,
    })
    const reset = async (): Promise<void> => {
      await destination.waitAccepted(1, HANG_MS)
      // A reset drops what hasn't arrived yet, as on any computer. So it waits until the relay has read the whole answer.
      await server.until(({ flows }) => flows[0]?.targetReadBytes === ANSWER_BYTES, HANG_MS)
      destination.accepted[0]!.socket.resetAndDestroy()
    }
    // A program that has ended already doesn't wait for a reset.
    await Promise.race([reset(), ran])
    const { stderr, exit } = await ran
    expect({
      said: new TextDecoder().decode(stderr.bytes),
      received: got.received,
      mismatch: got.firstMismatch,
      status: exit?.status,
    }).toEqual({
      said: "sent: right read: ECONNRESET again: right\n",
      received: ANSWER_BYTES,
      mismatch: -1,
      status: 0,
    })
  },
  2 * HANG_MS,
)
