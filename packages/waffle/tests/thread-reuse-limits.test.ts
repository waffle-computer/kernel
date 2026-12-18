import { describe, expect, test } from "bun:test"
import type { RuntimeChild, SharedGuestImages } from "../browser/process-broker/image-records.js"
import { keepWorker, takeWorker } from "../browser/process-broker/threads/reuse.js"
import { ThreadWorkerPool } from "../browser/process-broker/threads/worker-pool.js"
import {
  ThreadWorkerState,
  type ThreadWorkerRecord,
} from "../browser/process-broker/threads/worker-record.js"
import { onlineCpuCount } from "../core/control/thread-limits.js"
import type { RuntimeReservations } from "../memory/reservations.js"
import { outcomeWord } from "../proc/outcome.js"

// Which Workers a process image keeps once their threads ended.

const MIB = 1024 * 1024
const THREAD_BYTES = 200 * 1024

const ledger = (budgetBytes: number | null) =>
  ({ snapshot: () => ({ budgetBytes }) }) as unknown as RuntimeReservations
const UNBOUNDED = ledger(null)
const BOUNDED = ledger(300 * MIB)

/** A pool with a process image in it, and Workers whose thread just ended. */
function setup() {
  const shared = { sealed: false } as unknown as SharedGuestImages
  const main = { sharedGuest: shared, context: { outcome: outcomeWord() } }
  const pool = new ThreadWorkerPool(
    (error) => {
      throw error
    },
    { running: 0, idleStopping() {} },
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
