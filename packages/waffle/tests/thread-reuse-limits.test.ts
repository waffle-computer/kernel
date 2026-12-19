import { describe, expect, spyOn, test } from "bun:test"
import type { RuntimeChild, SharedGuestImages } from "../browser/process-broker/image-records.js"
import { keepWorker, takeWorker } from "../browser/process-broker/threads/reuse.js"
import type { ThreadImageClock } from "../browser/process-broker/threads/clock.js"
import { ThreadWorkerPool } from "../browser/process-broker/threads/worker-pool.js"
import {
  ThreadWorkerState,
  type ThreadWorkerRecord,
} from "../browser/process-broker/threads/worker-record.js"
import {
  IDLE_THREAD_WORKER_MS,
  onlineCpuCount,
  THREAD_IMAGE_STOP_WAIT_MS,
} from "../core/control/thread-limits.js"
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
  const shared = { sealed: false, largestThread: 0 } as unknown as SharedGuestImages
  const main = { sharedGuest: shared, context: { outcome: outcomeWord() } }
  const pool = new ThreadWorkerPool(
    (error) => {
      throw error
    },
    { running: 0, workerLeaving() {} },
    clock,
    clock,
  )
  const ended = (changes: object = {}) =>
    ({
      state: ThreadWorkerState.ENDING,
      launch: 1,
      mappedBytes: THREAD_BYTES,
      earlierBytes: 0,
      failed: false,
      image: { exitProvable: true, exitProof: () => new Promise(() => {}) },
      ...changes,
    }) as unknown as ThreadWorkerRecord
  const keep = (worker: ThreadWorkerRecord, reservations = UNBOUNDED) =>
    keepWorker(main as unknown as RuntimeChild, worker, pool, reservations, () => {})
  return { ended, keep, main, pool, shared }
}

/**
 * The bytes one Worker holds when the page stops it for what its realm may hold. Each of its
 * threads leaves `THREAD_BYTES`. One on another Worker left `elsewhere` bytes before.
 */
function heldAtStop(reservations: RuntimeReservations, elsewhere = 0): number {
  const { ended, keep, pool, shared } = setup()
  if (elsewhere) keep(ended({ mappedBytes: elsewhere }))
  const worker = ended()
  while (keep(worker, reservations)) {
    expect(takeWorker(shared, pool)).toBe(worker)
    expect(worker.state).toBe(ThreadWorkerState.RUNNING)
    worker.state = ThreadWorkerState.ENDING
    Object.assign(worker, { mappedBytes: worker.mappedBytes + THREAD_BYTES })
  }
  return worker.mappedBytes
}

/** The whole threads that fit in `bytes`, in bytes. */
const threadsIn = (bytes: number) => Math.floor(bytes / THREAD_BYTES) * THREAD_BYTES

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
    expect(heldAtStop(reservations)).toBe(threadsIn(most))
  })

  test("a Worker until the largest thread of any Worker would no longer fit", () => {
    const largest = 10 * THREAD_BYTES
    expect(heldAtStop(UNBOUNDED, largest)).toBe(threadsIn(16 * MIB - largest) + THREAD_BYTES)
  })

  test("a Worker for half the limit after a thread that alone passed it", () => {
    expect(heldAtStop(UNBOUNDED, 20 * MIB)).toBe(threadsIn(8 * MIB) + THREAD_BYTES)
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

/** A pool on a clock the test moves, with Workers that note their stop. */
function idleSetup() {
  const time = manualClock()
  const { ended, main, pool, shared } = setup(time.clock)
  const stopped: ThreadWorkerRecord[] = []
  const keep = () => {
    const worker = ended({ exited: Promise.withResolvers<void>() })
    const stop = () => {
      stopped.push(worker)
      pool.leaving(worker)
    }
    expect(keepWorker(main as unknown as RuntimeChild, worker, pool, UNBOUNDED, stop)).toBe(true)
    return worker
  }
  return { ...time, keep, pool, shared, stopped }
}

describe("a program refused for memory", () => {
  /** Whether `room` settled, once every callback that was due ran. */
  async function settled(room: Promise<void>): Promise<boolean> {
    return Promise.race([room.then(() => true), Bun.sleep(0).then(() => false)])
  }

  test("waits for nothing when no Worker is idle or leaving", async () => {
    const { keep, pool } = idleSetup()
    expect(pool.evictAll()).toBeUndefined()
    const worker = keep()
    const room = pool.evictAll()!
    worker.exited.resolve()
    await room
    expect(pool.evictAll()).toBeUndefined()
  })

  test("waits for every idle Worker, as does one refused after it", async () => {
    const { keep, pending, pool, stopped } = idleSetup()
    const workers = [keep(), keep()]
    const rooms = [pool.evictAll()!, pool.evictAll()!]
    expect(stopped).toEqual(workers)
    workers[0]!.exited.resolve()
    expect(await Promise.all(rooms.map(settled))).toEqual([false, false])
    workers[1]!.exited.resolve()
    expect(await Promise.all(rooms.map(settled))).toEqual([true, true])
    expect(pending()).toBe(0)
  })

  test("waits for a Worker that stopped because no thread took it", async () => {
    const { advance, keep, pool, stopped } = idleSetup()
    const worker = keep()
    advance(IDLE_THREAD_WORKER_MS)
    expect(stopped).toEqual([worker])
    const room = pool.evictAll()!
    expect(await settled(room)).toBe(false)
    worker.exited.resolve()
    expect(await settled(room)).toBe(true)
  })

  test("waits no longer than a thread launch does for a stop that hangs", async () => {
    const { advance, keep, pool } = idleSetup()
    keep()
    const room = pool.evictAll()!
    advance(THREAD_IMAGE_STOP_WAIT_MS - 1)
    expect(await settled(room)).toBe(false)
    advance(1)
    expect(await settled(room)).toBe(true)
  })
})

describe("a Worker that stays idle", () => {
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
    process.pool.leaving(worker)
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
