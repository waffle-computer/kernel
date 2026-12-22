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

const THREAD_CLOCK = "i32.const 3)"
const BUSY_NS = 20_000_000n
/** Works until its thread's clock shows some time, and traps when a wake takes any of it back. */
const worker = {
  imports: guest.imports,
  start: `(loop $busy
    ${readClock(BEFORE).replace("i32.const 1)", THREAD_CLOCK)}
    (br_if $busy (i64.lt_u (i64.load (i32.const ${BEFORE})) (i64.const ${BUSY_NS}))))`,
  end: `${readClock(AFTER).replace("i32.const 1)", THREAD_CLOCK)}
    (if (i64.lt_s ${elapsed} (i64.const 0)) (then unreachable))`,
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

/** Run `program` in a terminal until it sleeps, wake it with a line, and expect it to exit well. */
async function sleepOnce(
  guest: Parameters<typeof prepareSleepLeaf>[1],
  beforeStart: () => void = () => {},
): Promise<void> {
  const prepared = await prepareSleepLeaf(SLEEP_ARENA, guest)
  await withIsolatedLedger(sleepPlatform, async () => {
    beforeStart()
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
}

test.each([-HOUR_MS, HOUR_MS])(
  "a program that wakes in a Worker whose clock is %d ms off keeps its CLOCK_MONOTONIC",
  (stepMs) => sleepOnce(guest, () => driftProgramWorkers(stepMs)),
  90_000,
)

test("a program that wakes keeps the CPU time its thread had used", () => sleepOnce(worker), 90_000)
