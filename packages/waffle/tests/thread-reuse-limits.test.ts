import { describe, expect, spyOn, test } from "bun:test"
import type { RuntimeChild, SharedGuestImages } from "../browser/process-broker/image-records.js"
import { keepWorker, takeWorker } from "../browser/process-broker/threads/reuse.js"
import type { ThreadImageClock } from "../browser/process-broker/threads/images.js"
import { ThreadWorkerPool } from "../browser/process-broker/threads/worker-pool.js"
import {
  ThreadWorkerState,
  type ThreadWorkerRecord,
} from "../browser/process-broker/threads/worker-record.js"
import { IDLE_THREAD_WORKER_MS, onlineCpuCount } from "../core/control/thread-limits.js"
import type { RuntimeReservations } from "../memory/reservations.js"
import { outcomeWord } from "../proc/outcome.js"
import { manualClock } from "./fixtures/manual-clock.js"

// Which Workers a process image keeps once their threads ended.

const MIB = 1024 * 1024
const THREAD_BYTES = 200 * 1024

const ledger = (budgetBytes: number | null) =>
  ({ snapshot: () => ({ budgetBytes }) }) as unknown as RuntimeReservations
const UNBOUNDED = ledger(null)
const BOUNDED = ledger(300 * MIB)

/** A pool with a process image in it, and Workers whose thread just ended. */
function setup(clock?: ThreadImageClock) {
  const shared = { sealed: false } as unknown as SharedGuestImages
  const main = { sharedGuest: shared, context: { outcome: outcomeWord() } }
  const pool = new ThreadWorkerPool(
    (error) => {
      throw error
    },
    { running: 0, idleStopping() {} },
    clock,
  )
  const ended = (changes: object = {}) =>
    ({
      state: ThreadWorkerState.ENDING,
      launch: 1,
      mappedBytes: THREAD_BYTES,
      failed: false,
      image: { exitProvable: true, exitProof: () => new Promise(() => {}) },
      ...changes,
    }) as unknown as ThreadWorkerRecord
  const keep = (worker: ThreadWorkerRecord, reservations = UNBOUNDED) =>
    keepWorker(main as unknown as RuntimeChild, worker, pool, reservations, () => {})
  return { ended, keep, main, pool, shared }
}

/** How many threads one Worker runs before the page stops it for what its realm may hold. */
function threadsPerWorker(reservations: RuntimeReservations): number {
  const { ended, keep, pool, shared } = setup()
  const worker = ended()
  while (keep(worker, reservations)) {
    expect(takeWorker(shared, pool)).toBe(worker)
    expect(worker.state).toBe(ThreadWorkerState.RUNNING)
    worker.state = ThreadWorkerState.ENDING
    Object.assign(worker, { mappedBytes: worker.mappedBytes + THREAD_BYTES })
  }
  return worker.launch
}

describe("a process image keeps", () => {
  test.each([
    ["one idle Worker per reported CPU", UNBOUNDED, onlineCpuCount()],
    ["one idle Worker on a page with a memory budget", BOUNDED, 1],
  ])("%s", (_name, reservations, most) => {
    const { ended, keep } = setup()
    let kept = 0
    while (keep(ended(), reservations)) kept++
    expect(kept).toBe(most)
  })

  test.each([
    ["16 MiB", UNBOUNDED, 16 * MIB],
    ["2 MiB on a page with a memory budget", BOUNDED, 2 * MIB],
  ])("a Worker until its threads' buffers would pass %s", (_name, reservations, most) => {
    expect(threadsPerWorker(reservations)).toBe(Math.floor(most / THREAD_BYTES))
  })

  test.each([
    ["is stopping already", { state: ThreadWorkerState.STOPPING }],
    ["failed", { failed: true }],
    ["has an exit nothing can prove", { image: { exitProvable: false } }],
  ])("no Worker that %s", (_name, changes) => {
    const { ended, keep, pool, shared } = setup()
    expect(keep(ended(changes))).toBe(false)
    expect(pool.idleOf(shared)).toBe(0)
  })

  test("no Worker once its memory closes, its main image stops or the runtime is disposed", () => {
    const closing = setup()
    Object.assign(closing.shared, { sealed: true })
    expect(closing.keep(closing.ended())).toBe(false)
    const stopping = setup()
    Object.assign(stopping.main, { stopping: Promise.resolve() })
    expect(stopping.keep(stopping.ended())).toBe(false)
    const disposed = setup()
    disposed.pool.dispose()
    expect(disposed.keep(disposed.ended())).toBe(false)
  })
})

describe("a Worker that stays idle", () => {
  const exited = Promise.withResolvers<void>()

  /** A pool on a clock the test moves, with Workers that note their stop. */
  function idleSetup() {
    const time = manualClock()
    const { ended, main, pool, shared } = setup(time.clock)
    const stopped: ThreadWorkerRecord[] = []
    const keep = () => {
      const worker = ended({ exited })
      const stop = () => {
        stopped.push(worker)
        pool.idleStopping(worker)
      }
      expect(keepWorker(main as unknown as RuntimeChild, worker, pool, UNBOUNDED, stop)).toBe(true)
      return worker
    }
    return { ...time, keep, pool, shared, stopped }
  }

  test("stops after its time, the longest idle one first, with one timer for all", () => {
    const { advance, keep, pending, pool, shared, stopped } = idleSetup()
    expect(pending()).toBe(0)
    const first = keep()
    advance(IDLE_THREAD_WORKER_MS / 2)
    const second = keep()
    expect(pending()).toBe(1)
    advance(IDLE_THREAD_WORKER_MS / 2 - 1)
    expect(stopped).toEqual([])
    advance(1)
    expect(stopped).toEqual([first])
    expect(pool.idleOf(shared)).toBe(1)
    expect(pending()).toBe(1)
    advance(IDLE_THREAD_WORKER_MS)
    expect(stopped).toEqual([first, second])
    expect(pending()).toBe(0)
  })

  test("is not stopped once a launch took it, and waits its full time again", () => {
    const { advance, keep, pending, pool, shared, stopped } = idleSetup()
    const worker = keep()
    advance(IDLE_THREAD_WORKER_MS - 1)
    expect(takeWorker(shared, pool)).toBe(worker)
    expect(pending()).toBe(0)
    advance(IDLE_THREAD_WORKER_MS)
    expect(stopped).toEqual([])
    const again = keep()
    advance(IDLE_THREAD_WORKER_MS - 1)
    expect(stopped).toEqual([])
    advance(1)
    expect(stopped).toEqual([again])
  })

  test("is left alone by a timer that fires after a launch took it", () => {
    const fired: (() => void)[] = []
    let now = 0
    const after = (_ms: number, fire: () => void) => {
      fired.push(fire)
      return () => {} // Too late to cancel.
    }
    const { ended, main, pool, shared } = setup({ now: () => now, after })
    const stop = () => {
      throw new Error("a Worker with a thread was stopped")
    }
    keepWorker(main as unknown as RuntimeChild, ended(), pool, UNBOUNDED, stop)
    takeWorker(shared, pool)
    now = IDLE_THREAD_WORKER_MS
    for (const fire of fired) fire()
    expect(fired).toHaveLength(1)
  })

  test("leaves no timer once its process or the page ends", () => {
    const process = idleSetup()
    const worker = process.keep()
    process.pool.idleStopping(worker)
    expect(process.pending()).toBe(0)
    const page = idleSetup()
    page.keep()
    page.pool.dispose()
    expect(page.pending()).toBe(0)
  })

  test("does not keep the host process alive", () => {
    const timers = spyOn(globalThis, "setTimeout")
    try {
      const { ended, keep, pool } = setup()
      keep(ended())
      const timer = timers.mock.results.at(-1)!.value as ReturnType<typeof setTimeout>
      expect(timers.mock.lastCall![1]).toBeGreaterThan(0)
      expect(timer.hasRef()).toBe(false)
      pool.dispose()
    } finally {
      timers.mockRestore()
    }
  })
})
