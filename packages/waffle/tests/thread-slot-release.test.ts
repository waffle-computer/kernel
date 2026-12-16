import { describe, expect, test } from "bun:test"
import { controlLoad } from "../core/control/cells.ts"
import { PARK_LANE_BYTES } from "../core/control/park-lane.ts"
import { MAX_PROCESS_THREADS } from "../core/control/thread-limits.ts"
import { MAIN_THREAD_ID } from "../proc/directory/arbiter.ts"
import { OwnerThreads, type ThreadReservation } from "../proc/owner/threads.ts"
import { ProcessErrno, ProcessError } from "../proc/types.ts"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.ts"

/** Long enough that a test only passes when something other than the slot wait ends the wait. */
const HANG_CAP_MS = 60_000
/** Short enough to run the expiry in a unit test. */
const SHORT_WAIT_MS = 20
const MAIN_KEY = 1
const FIRST_THREAD_KEY = 2
const FIRST_SECONDARY_TID = MAIN_THREAD_ID + 1

/** One process row whose main image is registered, with every secondary slot bound. */
function fullProcess(slotWaitMs: number) {
  const transport = createWorkerProcessTransport({ capacity: 4 })
  const row = workerProcessState(transport)
  const handle = { directory: transport.directory, slot: transport.slot, pid: transport.pid }
  const epoch = controlLoad(row.imageAdmission, 0)
  let nextTask = 100
  const threads = new OwnerThreads({
    allocateTaskId: () => nextTask++,
    jobStopped: () => false,
    slotWaitMs,
  })
  const parkLane = () => new SharedArrayBuffer(PARK_LANE_BYTES)
  threads.registerMain({ key: MAIN_KEY, handle, generation: epoch, parkLane: parkLane() })
  const keys = Array.from({ length: MAX_PROCESS_THREADS }, (_, index) => FIRST_THREAD_KEY + index)
  for (const key of keys)
    threads.bindThread(threads.reserveThread(handle, epoch), { key, parkLane: parkLane() })
  const cancel = new AbortController()
  const waitForSlot = () => threads.reserveThreadWhenFree(handle, epoch, cancel.signal)
  return { threads, handle, epoch, keys, cancel, waitForSlot }
}

/** A promise's outcome, readable without awaiting it. */
function observe<T>(promise: Promise<T>) {
  const seen: { value?: T; error?: unknown; settled: boolean } = { settled: false }
  promise.then(
    (value) => Object.assign(seen, { value, settled: true }),
    (error: unknown) => Object.assign(seen, { error, settled: true }),
  )
  return seen
}

function errnoOf(error: unknown): number | undefined {
  return error instanceof ProcessError ? error.errno : undefined
}

describe("thread slot release", () => {
  test("a retired thread stops counting against the process cap before its stop witness", () => {
    const p = fullProcess(HANG_CAP_MS)
    expect(errnoOf(catchSync(() => p.threads.reserveThread(p.handle, p.epoch)))).toBe(
      ProcessErrno.AGAIN,
    )
    p.threads.retire(p.keys[0]!)
    const reservation = p.threads.reserveThread(p.handle, p.epoch)
    expect(reservation.tid).toBe(FIRST_SECONDARY_TID + MAX_PROCESS_THREADS)
    // The image still owes its stop witness: fork and the stop quorum still see it.
    expect(p.threads.image(p.keys[0]!)?.retired).toBe(true)
    expect(p.threads.hasSiblings(MAIN_KEY)).toBe(true)
  })

  test("a spawn at the cap waits for a thread to retire, then reserves its place", async () => {
    const p = fullProcess(HANG_CAP_MS)
    const waiting = observe(p.waitForSlot())
    await Bun.sleep(0)
    expect(waiting.settled).toBe(false)
    p.threads.retire(p.keys[0]!)
    await until(() => waiting.settled)
    expect(waiting.error).toBeUndefined()
    expect((waiting.value as ThreadReservation).tid).toBe(
      FIRST_SECONDARY_TID + MAX_PROCESS_THREADS,
    )
  })

  test("one retirement admits one of several waiting spawns", async () => {
    const p = fullProcess(HANG_CAP_MS)
    const first = observe(p.waitForSlot())
    const second = observe(p.waitForSlot())
    p.threads.retire(p.keys[0]!)
    await until(() => first.settled || second.settled)
    await Bun.sleep(0)
    expect([first.settled, second.settled].filter(Boolean)).toHaveLength(1)
    p.threads.imageStopped(p.keys[1]!)
    await until(() => first.settled && second.settled)
    expect([first.error, second.error]).toEqual([undefined, undefined])
  })

  test("a dropped reservation wakes a waiting spawn", async () => {
    const p = fullProcess(HANG_CAP_MS)
    p.threads.retire(p.keys[0]!)
    const held = p.threads.reserveThread(p.handle, p.epoch)
    const waiting = observe(p.waitForSlot())
    await Bun.sleep(0)
    expect(waiting.settled).toBe(false)
    p.threads.dropReservation(held)
    await until(() => waiting.settled)
    expect(waiting.error).toBeUndefined()
  })

  test("with no thread retiring, the spawn past the cap answers EAGAIN after the slot wait", async () => {
    const p = fullProcess(SHORT_WAIT_MS)
    const refused = await p.waitForSlot().catch((error: unknown) => error)
    expect(errnoOf(refused)).toBe(ProcessErrno.AGAIN)
  })

  test("a caller that retires while waiting answers ESRCH", async () => {
    const p = fullProcess(HANG_CAP_MS)
    const waiting = observe(p.waitForSlot())
    p.cancel.abort()
    await until(() => waiting.settled)
    expect(errnoOf(waiting.error)).toBe(ProcessErrno.SRCH)
  })

  test("an exec seal ends the wait with EAGAIN", async () => {
    const p = fullProcess(HANG_CAP_MS)
    const waiting = observe(p.waitForSlot())
    await Bun.sleep(0)
    p.threads.sealExec(p.handle, MAIN_KEY, p.epoch)
    await until(() => waiting.settled)
    expect(errnoOf(waiting.error)).toBe(ProcessErrno.AGAIN)
  })
})

function catchSync(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = performance.now() + HANG_CAP_MS
  while (!ready()) {
    if (performance.now() > deadline) throw new Error("hang cap")
    await Bun.sleep(1)
  }
}
