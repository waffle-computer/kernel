/** A program behind a lane waits for its child, which an alarm ends while it makes no call. No bell rings for that. */
import { afterEach, expect, test } from "bun:test"
import { I32, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { exited, Signal } from "../../../kernel/tables/layout.ts"
import { build, call, constant, DROP } from "../worker/module.ts"
import { givesWorkers, type Lanes, openLanes } from "./lane-page.ts"
import { spawns } from "./one-file/programs.ts"
import { auditKernel } from "../audit/kernel.ts"

const HANG_MS = 20_000
/** So long that the child runs by then, and its parent waits. */
const RINGS_AFTER_US = 300_000n
/** Seconds and microseconds, for later rings and for the first. */
const ONCE = [0n, 0n, 0n, RINGS_AFTER_US]
const [LOOP, BR] = [0x03, 0x0c]
enum At {
  TIMER = 8,
  BEFORE = 64,
}
/** Computes for ever in code that never looks for signals. */
const COMPUTES = build({
  imports: [
    { module: "runtime_proc", name: "itimer_set", params: [I32, I32, I32], results: [I32] },
  ],
  functions: [
    {
      code: constant(0).concat(constant(At.TIMER), constant(At.BEFORE), call(0), DROP, [
        LOOP,
        VOID,
        BR,
        0,
        Op.END,
      ]),
      export: "_start",
    },
  ],
  data: [{ at: At.TIMER, bytes: new Uint8Array(new BigInt64Array(ONCE).buffer) }],
})

const workers: Worker[] = []
let lanes: Lanes | undefined
afterEach(() => {
  lanes?.close()
  for (const worker of workers.splice(0)) worker.terminate()
})
test(
  "its parent hears of the end",
  async () => {
    const programs = { computes: COMPUTES, waits: spawns("/usr/bin/computes") }
    lanes = await openLanes(programs, Object.keys(programs), givesWorkers(workers))
    const pid = lanes.start("/usr/bin/waits")
    expect(await lanes.ended()).toEqual([pid, exited(Signal.ALRM)])
    expect(auditKernel(lanes.kernel)).toEqual([])
  },
  HANG_MS,
)
