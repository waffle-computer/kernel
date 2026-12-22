import { afterEach, expect, test } from "bun:test"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { SKEW_PARAMETER } from "./fixtures/skewed-origin.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SleepObserver, sleepPlatform, SLEPT, WOKE } from "./sleep-observer.js"
import { prepareSleepLeaf, SLEEP_ARENA } from "./sleep-worker-fixture.js"

useGlobalWorkerRestore(afterEach)

const PATH = "/bin/sleep-clock"
const HOUR_MS = 3_600_000
/** Longer than the program can sleep here, and far below the hour between two Workers' clocks. */
const PATIENCE_NS = 600_000_000_000n
const BEFORE = 528
const AFTER = 536

const readClock = (at: number) =>
  `(if (call $clock (i32.const 1) (i64.const 0) (i32.const ${at})) (then unreachable))`
const elapsed = `(i64.sub (i64.load (i32.const ${AFTER})) (i64.load (i32.const ${BEFORE})))`

/** Traps when CLOCK_MONOTONIC went back, or jumped, between its first reading and its wake. */
const guest = {
  imports: `(import "wasi_snapshot_preview1" "clock_time_get"
    (func $clock (param i32 i64 i32) (result i32)))`,
  start: readClock(BEFORE),
  end: `${readClock(AFTER)}
    (if (i64.lt_s ${elapsed} (i64.const 0)) (then unreachable))
    (if (i64.gt_s ${elapsed} (i64.const ${PATIENCE_NS})) (then unreachable))`,
}

/** Start each program Worker with its clock `stepMs` further off than the one before. */
function driftProgramWorkers(stepMs: number): void {
  let started = 0
  // Swapped in under the runtime, because only the runtime's own program Worker may sleep.
  swapGlobalWorker(
    class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        if (options?.name !== "waffle-preview1") {
          super(url, options)
          return
        }
        const env = { ...process.env, [SKEW_PARAMETER]: String(stepMs * started++) }
        super(new URL("./fixtures/skewed-preview1-worker.ts", import.meta.url), { ...options, env })
      }
    },
  )
}

test.each([-HOUR_MS, HOUR_MS])(
  "a program that wakes in a Worker whose clock is %d ms off keeps its CLOCK_MONOTONIC",
  async (stepMs) => {
    const prepared = await prepareSleepLeaf(SLEEP_ARENA, guest)
    await withIsolatedLedger(sleepPlatform, async () => {
      driftProgramWorkers(stepMs)
      const observer = new SleepObserver()
      const runtime = createRuntime({
        sharedMemory: sleepPlatform,
        filesystem: { storage: "memory" },
      })
      try {
        const program = {
          path: PATH,
          source: async () => prepared.bytes,
          prepared: prepared.receipt,
        }
        await installPrograms(runtime, [
          defineProgramPackage({ name: "sleep-clock", programs: [program] }),
        ])
        const terminal = runtime.openTerminal()
        const command = runtime.spawn(PATH, [], { terminal })
        await observer.settled(1, command.result)
        expect(terminal.write(new TextEncoder().encode("K\n"))).toBe(2)
        const { exit } = await bounded(command.result, 30_000, "terminal read")
        expect(exit).toMatchObject({ code: "K".charCodeAt(0) })
        expect(observer.trace).toEqual(SLEPT.concat(WOKE))
      } finally {
        observer.restore()
        await runtime.dispose()
      }
    })
  },
  90_000,
)
