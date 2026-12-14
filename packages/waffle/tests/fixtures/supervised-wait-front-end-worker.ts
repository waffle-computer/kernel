import { bindDelivery, type WaitDelivery } from "./wait-delivery.js"
import { WorkerCopyFence } from "../../browser/worker/copy-fence.js"
import { observeWorkerWrites } from "../../proc/intrinsics/core.js"
import { Wasi } from "../../core/wasi.js"
import { TestVfs } from "../vfs-test-fs.js"
import { parentPort, workerData } from "node:worker_threads"
import { createJobStopController } from "../../browser/worker/job-stop.js"
import { createFrontEndWaitImports } from "../../browser/worker/supervised-waits.js"
import { ParkLaneWord, parkLaneStopAck } from "../../core/control/park-lane.js"
import { terminalInterrupt } from "../../interrupt/check.js"
import type { OutcomeWord } from "../../proc/outcome.js"

/** The front-end's supervised waits over a real park lane and job-stop cells, in their own Worker. */
export interface FrontEndWaitInput {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly memory: WebAssembly.Memory
  readonly parkLane: SharedArrayBuffer
  readonly copyControl?: SharedArrayBuffer
  readonly jobStop: SharedArrayBuffer
  readonly outcome: OutcomeWord
  /** `[0]` is set once the waiter sits between its terminal check and its sleep; `[1]` lets it on. */
  readonly gate: Int32Array
  readonly address: number
  readonly expected: number | bigint
  /** Hold the waiter in the check-to-sleep window until the test opens the gate. */
  readonly window: boolean
  readonly delivery?: WaitDelivery
}

export type FrontEndWaitReply =
  | { readonly kind: "returned"; readonly result: number; readonly parks: number }
  | { readonly kind: "trapped"; readonly native: boolean; readonly parks: number }

const input: FrontEndWaitInput = workerData
const port = parentPort
if (!port) throw new Error("missing owned parent port")
let checks = 0
let parks = 0
function hold() {
  Atomics.store(input.gate, 0, 1)
  Atomics.notify(input.gate, 0)
  if (input.window) Atomics.wait(input.gate, 1, 0)
}
const delivery = input.delivery ? bindDelivery(input.delivery, hold) : undefined
const terminal = () => {
  const value = terminalInterrupt(input.outcome)
  if (!delivery && ++checks === 1) hold()
  return value
}
// The outcome word stands in for the fatal interrupt word here. The front-end's fatal check does
// not throw for a fatal interrupt that is published but not yet claimed, so this one never
// throws: a kill published during a stop reaches the guest only through the wait's terminal check.
const jobStop = createJobStopController(
  undefined,
  () => true,
  () => {},
)
jobStop.bind(
  new Int32Array(input.jobStop),
  // An owner-registered image acknowledges in its park lane's own STOP_ACK word.
  parkLaneStopAck(input.parkLane),
  undefined,
  new Int32Array(input.parkLane, ParkLaneWord.PARK * 4, 1),
)
const waits = createFrontEndWaitImports({
  parkLane: input.parkLane,
  memory: () => input.memory,
  terminal,
  signals: delivery?.binding,
  stop: {
    onFutexWaitEnter: () => jobStop.onFutexWaitEnter(),
    onFutexWaitExit: () => jobStop.onFutexWaitExit(),
    isStopped: () => jobStop.isStopped(),
    parkWhileStopped: () => {
      parks++
      jobStop.parkWhileStopped()
    },
  },
})
function instantiate() {
  const module = new WebAssembly.Module(input.bytes)
  const env = { memory: input.memory, value: () => 17 }
  const runtime_proc = { __waffle_fatal: () => terminalInterrupt(input.outcome), ...waits }
  if (!input.copyControl) return new WebAssembly.Instance(module, { env, runtime_proc })
  const wasi = new Wasi({
    args: [],
    env: {},
    preopens: {},
    fs: new TestVfs(),
    stdout() {},
    stderr() {},
    sleep() {},
    namespaces: { runtime_proc },
    guardImport() {},
  })
  const writer = new WorkerCopyFence(
    input.copyControl,
    new Int32Array(input.parkLane, 0, 1),
    () => {},
    () => {
      if (terminalInterrupt(input.outcome)) throw new Error("fatal wake re-entered the writer")
      jobStop.parkWhileStopped()
    },
    jobStop.acknowledgeDrain,
  )
  observeWorkerWrites(writer)
  return new WebAssembly.Instance(module, wasi.imports(module, { env }))
}

try {
  const instance = instantiate()
  const run = instance.exports.run
  if (typeof run !== "function") throw new Error("missing test entry")
  let result = run(input.address, input.expected, -1n)
  if (delivery?.betweenWaits()) {
    if (result !== 0) throw new Error("the pending signal did not prevent sleep")
    result = run(input.address, input.expected, -1n)
  }
  port.postMessage({ kind: "returned", result, parks } satisfies FrontEndWaitReply)
} catch (error) {
  const native = error instanceof WebAssembly.RuntimeError
  port.postMessage({ kind: "trapped", native, parks } satisfies FrontEndWaitReply)
} finally {
  observeWorkerWrites(undefined)
  port.close()
}
