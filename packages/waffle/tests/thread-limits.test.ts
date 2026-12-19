import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { MAX_PROCESS_THREADS, MAX_RUNTIME_THREADS } from "../core/control/thread-limits.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { STORM_ROUNDS, runThreadLimits } from "./thread-limits-browser.js"

useGlobalWorkerRestore(afterEach)
/** A hang cap only; the browser runner runs the same cases on every engine. */
setDefaultTimeout(300_000)

test("threads fill the process and page caps, storm at the cap, and the CPU count stays capped", async () => {
  const report = await runThreadLimits(true)
  expect(report.pageCap.tasks).toBe(MAX_PROCESS_THREADS + 1)
  expect(report.pageCap.threadImages).toBe(MAX_RUNTIME_THREADS + 1)
  expect(report.storm.threadImages).toBe(2 * MAX_PROCESS_THREADS * STORM_ROUNDS)
  // The page limit counts Workers until they are gone, not threads until they end.
  expect(report.storm.peakThreadImages).toBeLessThanOrEqual(MAX_RUNTIME_THREADS)
})
