/** Programs of the image come over the network when somebody first wants them. */
import { afterAll, expect, test } from "bun:test"
import { addFeatures } from "../../../kernel/features.ts"
import { installNow, SystemImage } from "../../../kernel/late/system-image.ts"
import { imageOf, type PackedProgram } from "../../../kernel/worker/programs.ts"
import { StartHost } from "../../../kernel/worker/start-host.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { pageOn } from "../apps/page.ts"
import {
  Errno,
  exited,
  Files,
  Kernel,
  kernelLayout,
  newMemory,
  SharedStore,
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
const server = Bun.serve({
  port: 0,
  fetch() {
    asked++
    const headers = { "content-type": "application/wasm" }
    return new Response(answer === OK ? bytes : null, { status: answer, headers })
  },
})
afterAll(() => server.stop(true))

function boot(): StartHost {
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
