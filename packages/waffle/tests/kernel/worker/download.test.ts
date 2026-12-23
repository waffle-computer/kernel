/** Programs of the image come over the network when somebody first wants them. */
import { afterAll, beforeEach, expect, test } from "bun:test"
import { addFeatures } from "../../../kernel/features.ts"
import { installNow, SystemImage } from "../../../kernel/late/system-image.ts"
import { imageOf, type PackedProgram } from "../../../kernel/worker/programs.ts"
import { StartHost, type WaitingRequest } from "../../../kernel/worker/start-host.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { pageOn } from "../apps/page.ts"
import {
  appCount,
  endApp,
  Errno,
  exited,
  Files,
  Kernel,
  kernelLayout,
  newMemory,
  SharedStore,
  Signal,
  startErrnoOf,
} from "../core.ts"
import { buildOf, packed } from "../packed.ts"
import { build, call, constant } from "./module.ts"

const HANG_MS = 20_000
const [OK, UNAVAILABLE] = [200, 503]
const EXIT = { module: "wasi_snapshot_preview1", name: "proc_exit", params: [I32], results: [] }
const SEVEN = build({
  imports: [EXIT],
  functions: [{ code: constant(7).concat(call(0)), export: "_start" }],
})
const noForks = (): never => {
  throw new Error("this program does not fork")
}
const { bytes } = await packed("seven", SEVEN, { all: noForks, parts: noForks })
const PROGRAMS: readonly PackedProgram[] = [
  { id: "seven", path: "/usr/bin/seven", aliases: [], size: bytes.length, source: buildOf(bytes) },
]

let [asked, answer] = [0, OK]
/** Until this is settled, no request gets an answer. */
let open: Promise<void> | undefined
beforeEach(() => {
  asked = 0
  answer = OK
  open = undefined
})
const server = Bun.serve({
  port: 0,
  async fetch() {
    asked++
    await open
    const headers = { "content-type": "application/wasm" }
    return new Response(answer === OK ? bytes : null, { status: answer, headers })
  },
})
afterAll(() => server.stop(true))

function boot(newRequest?: () => WaitingRequest): StartHost {
  const at = kernelLayout({})
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const files = new Files(memory, at, 1)
  installNow(files, new SystemImage(imageOf(PROGRAMS)))
  addFeatures()
  const host = new StartHost(
    new Kernel(memory, at, 0),
    files,
    PROGRAMS,
    (file) => `${server.url}${file}`,
    { diagnostic: () => {}, askTurn: (turn) => void setImmediate(turn) },
    newRequest,
  )
  host.open()
  return host
}

test(
  "a program whose download failed can start once it can be had, and is then kept",
  async () => {
    const { start, ended } = pageOn(boot())
    answer = UNAVAILABLE
    for (const tries of [1, 2]) {
      const failed = start("/usr/bin/seven")
      const [pid, status] = await ended()
      expect([pid, startErrnoOf(status), asked]).toEqual([failed, Errno.IO, tries])
    }
    answer = OK
    for (const requests of [3, 3]) {
      const pid = start("/usr/bin/seven")
      expect(await ended()).toEqual([pid, exited(7)])
      expect(asked).toBe(requests)
    }
  },
  HANG_MS,
)
test(
  "a download that fails after its command was killed is not the failure of the next command",
  async () => {
    const { start, ended, kernel } = pageOn(boot())
    const gate = Promise.withResolvers<void>()
    open = gate.promise
    answer = UNAVAILABLE
    const killed = start("/usr/bin/seven")
    while (asked === 0) await Bun.sleep(1)
    expect(endApp(kernel, killed, Signal.KILL)).toBe(0)
    expect(await ended()).toEqual([killed, Signal.KILL])
    gate.resolve()
    // The first request has failed by the time that later ones have their answers.
    for (let later = 0; later < 3; later++) await fetch(server.url)
    answer = OK
    const next = start("/usr/bin/seven")
    expect(await ended()).toEqual([next, exited(7)])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
/** Bun has no `XMLHttpRequest`. In a browser without a network `send` throws, and a server can also say no. */
class Unreachable implements WaitingRequest {
  readonly status = UNAVAILABLE
  readonly response = null
  responseType: XMLHttpRequestResponseType = ""
  open(): void {}
  send(): void {
    throw new DOMException("Failed to execute 'send'", "NetworkError")
  }
}
class Refusing extends Unreachable {
  override send(): void {}
}
test.each([
  ["there is no network", Unreachable],
  ["the server says no", Refusing],
])(
  "a copy of a program can't begin while its original can't be had, because %s",
  async (_, request) => {
    const host = boot(() => new request())
    host.files.putNow("/copy", new Uint8Array(bytes), 0o755)
    const { start, ended, kernel } = pageOn(host)
    const pid = start("/copy")
    const [over, status] = await ended()
    expect([over, startErrnoOf(status)]).toEqual([pid, Errno.IO])
    expect(appCount(kernel, pid)).toBe(0)
    expect(kernel.audit()).toEqual([])
    // The Worker goes on.
    const next = start("/usr/bin/seven")
    expect(await ended()).toEqual([next, exited(7)])
  },
  HANG_MS,
)
