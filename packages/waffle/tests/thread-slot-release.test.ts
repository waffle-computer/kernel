import { describe, expect, test } from "bun:test"
import { controlLoad } from "../core/control/cells.ts"
import { PARK_LANE_BYTES } from "../core/control/park-lane.ts"
import { MAX_PROCESS_THREADS } from "../core/control/thread-limits.ts"
import { MAIN_THREAD_ID } from "../proc/directory/arbiter.ts"
import { OwnerThreads } from "../proc/owner/threads.ts"
import { ProcessErrno, ProcessError } from "../proc/types.ts"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.ts"

const MAIN_KEY = 1
const FIRST_THREAD_KEY = 2
const FIRST_SECONDARY_TID = MAIN_THREAD_ID + 1
/** Spawns tried past a full cap: each must be refused, none may wait. */
const REFUSED_ATTEMPTS = MAX_PROCESS_THREADS + 1

/** One process row whose main image is registered, with every secondary slot bound and granted. */
function fullProcess() {
  const transport = createWorkerProcessTransport({ capacity: 4 })
  const row = workerProcessState(transport)
  const handle = { directory: transport.directory, slot: transport.slot, pid: transport.pid }
  const generation = controlLoad(row.imageAdmission, 0)
  let nextTask = 100
  const threads = new OwnerThreads({ allocateTaskId: () => nextTask++, jobStopped: () => false })
  const parkLane = () => new SharedArrayBuffer(PARK_LANE_BYTES)
  threads.registerMain({ key: MAIN_KEY, handle, generation, parkLane: parkLane() })
  const keys = Array.from({ length: MAX_PROCESS_THREADS }, (_, index) => FIRST_THREAD_KEY + index)
  for (const key of keys) {
    threads.bindThread(threads.reserveThread(handle, generation), { key, parkLane: parkLane() })
    threads.grantPermit(key)
  }
  const caller = (key: number) => ({ key, handle, generation })
  const reserve = () => threads.reserveThread(handle, generation)
  return { threads, handle, generation, keys, caller, reserve }
}

function errnoOf(run: () => unknown): number | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof ProcessError ? error.errno : undefined
  }
  return undefined
}

describe("thread exit announcement", () => {
  test("a spawn past a full cap answers EAGAIN at once, every time", () => {
    const p = fullProcess()
    const refusals = Array.from({ length: REFUSED_ATTEMPTS }, () => errnoOf(p.reserve))
    expect(refusals).toEqual(Array<number>(REFUSED_ATTEMPTS).fill(ProcessErrno.AGAIN))
  })

  test("an announced exit frees its place before the image retires or stops", () => {
    const p = fullProcess()
    const leaving = p.keys[0]!
    expect(p.threads.threadExit(p.caller(leaving))).toBe(true)
    const reservation = p.reserve()
    expect(reservation.tid).toBe(FIRST_SECONDARY_TID + MAX_PROCESS_THREADS)
    // Until its stop witness the image stays in fork's sibling check and the stop quorum.
    const image = p.threads.image(leaving)!
    expect(image.exited).toBe(true)
    expect(image.retired).toBe(false)
    expect(p.threads.hasSiblings(MAIN_KEY)).toBe(true)
    expect(errnoOf(p.reserve)).toBe(ProcessErrno.AGAIN)
  })

  test("an exited thread publishes no task and takes no signal", () => {
    const p = fullProcess()
    const leaving = p.keys[0]!
    const tid = p.threads.image(leaving)!.tid
    expect(p.threads.publicTaskId(p.caller(MAIN_KEY), tid)).toBeGreaterThan(0)
    p.threads.threadExit(p.caller(leaving))
    expect(p.threads.image(leaving)!.task).toBeUndefined()
    expect(errnoOf(() => p.threads.publicTaskId(p.caller(MAIN_KEY), tid))).toBe(ProcessErrno.SRCH)
    expect(p.threads.signalThreads(p.handle.pid).map((image) => image.key)).not.toContain(leaving)
  })

  test("only a granted, live secondary announces, and only once", () => {
    const p = fullProcess()
    expect(p.threads.threadExit(p.caller(MAIN_KEY))).toBe(false)
    const leaving = p.keys[0]!
    expect(p.threads.threadExit(p.caller(leaving))).toBe(true)
    expect(p.threads.threadExit(p.caller(leaving))).toBe(false)
    const retired = p.keys[1]!
    p.threads.retire(retired)
    expect(p.threads.threadExit(p.caller(retired))).toBe(false)
    const stale = { ...p.caller(p.keys[2]!), generation: p.generation + 1 }
    expect(p.threads.threadExit(stale)).toBe(false)
  })

  test("a thread that never announced frees its place when it retires", () => {
    const p = fullProcess()
    p.threads.retire(p.keys[0]!)
    expect(p.reserve().tid).toBe(FIRST_SECONDARY_TID + MAX_PROCESS_THREADS)
    expect(p.threads.hasSiblings(MAIN_KEY)).toBe(true)
  })

  test("an exiting thread cannot start an exec", () => {
    const p = fullProcess()
    const leaving = p.keys[0]!
    p.threads.threadExit(p.caller(leaving))
    expect(errnoOf(() => p.threads.sealExec(p.handle, leaving, p.generation, 0n, 0))).toBe(
      ProcessErrno.SRCH,
    )
  })
})
