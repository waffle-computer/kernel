import { afterAll, beforeAll, expect, test } from "bun:test"
import { Signal } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import type { Runtime } from "../runtime.js"
import {
  type DepthCall,
  depthCalls,
  DepthMemory,
  type DepthReport,
} from "./fixtures/import-depths-calls.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { deadline } from "./threads-runtime-regression-controls.js"

// Calls the runtime's real imports with every amount of stack left. An import may answer as it does
// with a whole stack, or let the stack overflow out. Any other answer is an overflow that a `catch`
// turned into an errno, after which the guest would run on.

const PROGRAM = "/bin/depths"
const OVERFLOWED = { kind: "signaled", code: Signal.SIGSEGV }
const RETURNED = { kind: "exited", code: 0 }
const errors: string[] = []
let runtime: Runtime
let channels = 0

const typeOf = (letter: string) => (letter === "l" ? "i64" : "i32")
const declaration = ({ module, name, params }: DepthCall) =>
  `(import "${module}" "${name}" (func (param ${Array.from(params, typeOf).join(" ")}) (result i32)))`

beforeAll(async () => {
  const source = await compileWat(
    "import-depths",
    `(module ${depthCalls.map(declaration).join("\n")}
      (import "wasi_snapshot_preview1" "fd_fdstat_set_flags" (func (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (func (export "_start")))`,
  )
  const worker = new URL("./fixtures/import-depths-worker.ts", import.meta.url)
  runtime = createThreadRuntime(true, errors, undefined, worker)
  const programs = [{ path: PROGRAM, source: () => Promise.resolve(source) }]
  await installPrograms(runtime, [defineProgramPackage({ name: "depths", programs })])
})

afterAll(() => runtime.dispose())

/** One process: every depth from `start` on, until the import has enough stack or loses its lane. */
async function reportFrom(call: number, start: number): Promise<DepthReport> {
  const name = `import-depths-${process.pid}-${channels++}`
  const channel = new BroadcastChannel(name)
  const report = new Promise<DepthReport>((resolve) => {
    channel.onmessage = ({ data }: MessageEvent<DepthReport>) => resolve(data)
  })
  try {
    const command = runtime.spawn(PROGRAM, [name, String(call), String(start)])
    const { exit } = await deadline(command.result, "the depths process did not end")
    const answer = await deadline(report, "the depths process sent no report")
    const ended = answer.ended ? OVERFLOWED : RETURNED
    expect(exit).toMatchObject(ended)
    return answer
  } finally {
    channel.close()
  }
}

for (const [index, { module, name }] of depthCalls.entries())
  test(
    `${module}.${name} never answers for a stack that ended inside it`,
    async () => {
      let ended = 0
      let returned = 0
      let next: number | undefined = 0
      while (next !== undefined) {
        const report: DepthReport = await reportFrom(index, next)
        expect(report.wrong).toEqual([])
        ended += report.ended
        returned += report.returned
        next = report.next
      }
      expect(ended).toBeGreaterThan(0)
      expect(returned).toBeGreaterThan(0)
    },
    TEST_CAP_MS,
  )

test("the depth test's memory layout keeps its buffers apart", () => {
  expect(DepthMemory.OUT + DepthMemory.OUT_BYTES).toBeLessThanOrEqual(DepthMemory.MISSING)
  expect(errors).toEqual([])
})
