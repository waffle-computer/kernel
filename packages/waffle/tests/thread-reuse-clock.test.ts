import { afterEach, beforeEach, expect, test } from "bun:test"
import { CpuFoldWord, directoryRowCpuFold } from "../proc/directory/admission.js"
import { processCpuTime } from "../proc/directory/cpu-time.js"
import { LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  awaitWord,
  GO,
  MAIN_READY,
  spawnThread,
  threaded,
  THREAD_FILESTAT,
  WORD64,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

// A Worker's threads share its realm but not its CPU time: an idle Worker uses none, and each
// thread's own clock starts at zero.

const IDLE_MS = 200
const BUSY_US = 100_000
const THREAD_CPU_CLOCK = 3
const readClock = (out: number) =>
  `(drop (call $clock (i32.const ${THREAD_CPU_CLOCK}) (i64.const 1) (i32.const ${out})))`

/** The first thread computes for `BUSY_US` of its own time; the second one reads its clock. */
const thread = `(if (i32.eqz (local.get $arg))
    (then (loop $busy
      ${readClock(THREAD_FILESTAT)}
      (br_if $busy (i64.lt_u (i64.load (i32.const ${THREAD_FILESTAT})) (i64.const ${BUSY_US * 1_000})))))
    (else ${readClock(WORD64)}))`
const main = spawnThread() + awaitWord(GO) + spawnThread("(i32.const 1)") + awaitWord(MAIN_READY)
const imports = `(import "wasi_snapshot_preview1" "clock_time_get"
  (func $clock (param i32 i64 i32) (result i32)))`

let launch: LaunchObserver
beforeEach(() => {
  launch = new LaunchObserver()
})
afterEach(() => launch.dispose())
useGlobalWorkerRestore(afterEach)

test(
  "an idle Worker uses no CPU time, and its next thread's clock starts at zero",
  async () => {
    const command = await launch.start(await threaded(main, thread, imports))
    const service = await launch.program.runtime.processes()
    const { worker } = launch.images.launches[0]!
    await eventually(() => service.isIdleWorker(worker), true)
    await eventually(() => launch.waitOf(launch.main!)?.address, GO)

    const mainHandle = launch.main!.runtimeProcess!
    const used = processCpuTime(mainHandle.directory, mainHandle.slot, mainHandle.pid)
    expect(used).toBeGreaterThanOrEqual(BUSY_US)
    // Secondary CPU slot has been folded and freed once the thread Worker became idle.
    expect(
      Atomics.load(
        directoryRowCpuFold(mainHandle.directory, mainHandle.slot),
        CpuFoldWord.SECONDARY_COUNT,
      ),
    ).toBe(0)
    await Bun.sleep(IDLE_MS)
    expect(processCpuTime(mainHandle.directory, mainHandle.slot, mainHandle.pid)).toBe(used)

    const { memory } = launch.images
    launch.images.signal(GO)
    await eventually(() => launch.images.launches.length, 2)
    expect(launch.images.launches[1]!.worker).toBe(worker)
    await eventually(() => service.isIdleWorker(worker), true)
    const [first] = new BigUint64Array(memory.buffer, WORD64, 1)
    expect(first).toBeLessThan(BigInt(BUSY_US * 1_000))

    launch.images.signal(MAIN_READY)
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)
