// What a sibling thread and an exit can do while the owner seals an exec. The seal runs with a
// test-owned Atomics, so they act between any two of its writes.
import { afterEach, expect, test } from "bun:test"
import { bindImageParks, createJobStopController } from "../browser/worker/job-stop.js"
import { COPY_CONTROL_BYTES, PARK_LANE_BYTES } from "../core/control/park-lane.js"
import type { ControlCells } from "../proc/control.js"
import { reserveDirectoryProcess } from "../proc/directory.js"
import {
  ArbiterState,
  epochAdmits,
  MAIN_THREAD_ID,
  readArbiter,
} from "../proc/directory/arbiter.js"
import { observeWorkerWrites, workerWrites } from "../proc/intrinsics/core.js"
import { claimOutcome, claimThreadOutcome, readOutcome } from "../proc/outcome.js"
import { OWNER_DOORBELL_BYTES } from "../proc/owner/lane.js"
import { ProcessExitKind } from "../proc/types.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import { isolatedProcess } from "./fixtures/isolated-process.js"

const isolated = await isolatedProcess()
const { OwnerThreads } = isolated.load<typeof import("../proc/owner/threads.js")>("owner/threads")

const compare = isolated.atomics.compareExchange
afterEach(() => {
  observeWorkerWrites(undefined)
})

const MAIN_KEY = 1
const SIBLING_KEY = 2
class Unwound extends Error {}

/** A process with a granted sibling thread whose Worker has bound its parks to the process row. */
function threadedProcess() {
  const handle = createWorkerProcessTransport({ capacity: 4 })
  const { generation } = handle
  let nextTask = 100
  const threads = new OwnerThreads({ allocateTaskId: () => nextTask++, jobStopped: () => false })
  threads.registerMain({
    key: MAIN_KEY,
    handle,
    generation,
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
  })
  const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
  threads.bindThread(threads.reserveThread(handle, generation), { key: SIBLING_KEY, parkLane })
  threads.grantPermit(SIBLING_KEY)
  const row = workerProcessState(handle)
  /** What the arbiter said when the sibling's Worker chose to unwind its image. */
  const unwound: number[] = []
  bindImageParks(
    {
      processOwner: {
        doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES),
        fault: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
      },
      parkLane,
      copyControl: new SharedArrayBuffer(COPY_CONTROL_BYTES),
      runtimeProcess: handle,
    } as never,
    row as never,
    createJobStopController(
      undefined,
      () => true,
      () => {},
    ),
    new Int32Array(parkLane, 0, 1),
    () => {},
    () => {
      unwound.push(readArbiter(arbiterOf(row)).kind)
      throw new Unwound()
    },
  )
  return { handle, row, unwound, seal: () => threads.sealExec(handle, MAIN_KEY, generation) }
}
type Process = ReturnType<typeof threadedProcess>

function arbiterOf(row: Process["row"]): ControlCells {
  const { arbiter } = row.signals
  if (!arbiter) throw new Error("the process row has no arbiter")
  return arbiter
}

/** The sibling wakes from any supervised wait: it parked quiet and now resumes guest code. */
function resumeSibling({ unwound }: Process): void {
  if (unwound.length > 0) return
  workerWrites!.park()
  try {
    workerWrites!.resume()
  } catch (error) {
    // `unwound` records it.
    if (!(error instanceof Unwound)) throw error
  }
}

/** Run `step` before and after every compare-exchange of `seal`. */
function between(seal: () => void, step: () => void): void {
  isolated.atomics.compareExchange = ((...args: Parameters<typeof compare>) => {
    step()
    const previous = compare.apply(isolated.atomics, args)
    step()
    return previous
  }) as typeof Atomics.compareExchange
  try {
    seal()
  } finally {
    isolated.atomics.compareExchange = compare
  }
}

// A sibling that unwinds before the arbiter says why ends the process with a status of its own.
test("a sibling that wakes during an exec seal unwinds only for the exec", () => {
  const process = threadedProcess()
  between(process.seal, () => resumeSibling(process))
  expect(process.unwound).toEqual([ArbiterState.EXECING])
  expect(readArbiter(arbiterOf(process.row)).kind).toBe(ArbiterState.EXECING)
})

test("a sibling that wakes while an exec is refused keeps running", () => {
  const process = threadedProcess()
  const { handle } = process
  const { pid } = handle
  reserveDirectoryProcess(handle, pid + 1, pid, 1, pid, undefined, true, undefined, "thread")
  expect(() => between(process.seal, () => resumeSibling(process))).toThrow("sole process leader")
  resumeSibling(process)
  expect(process.unwound).toEqual([])
})

const KILLED = { kind: ProcessExitKind.SIGNALED, code: 9 } as const
const EXITED = { kind: ProcessExitKind.EXITED, code: 7 } as const

// The seal claims the arbiter first. An end the runtime records before the claim refuses the exec;
// one right after it overtakes the exec. Either way it keeps its result.
test.each([
  { landing: "before", step: 1, refused: true },
  { landing: "right after", step: 2, refused: false },
])("an end recorded $landing the exec's claim keeps its result", ({ step, refused }) => {
  const { handle, row, seal } = threadedProcess()
  const { outcome } = row.signals
  let steps = 0
  const exitAtStep = () => {
    if (++steps === step) claimOutcome(outcome, EXITED)
  }
  if (refused) expect(() => between(seal, exitAtStep)).toThrow("process is exiting")
  else between(seal, exitAtStep)
  expect(readOutcome(outcome)).toMatchObject(EXITED)
  expect(epochAdmits(arbiterOf(row), row.imageAdmission, handle.generation)).toBe(false)
})

test.each([
  { end: "another thread's exit", tid: 2, result: EXITED, wins: false },
  { end: "the exec caller's own exit", tid: MAIN_THREAD_ID, result: EXITED, wins: true },
  { end: "a signal another thread took", tid: 2, result: KILLED, wins: true },
])("$end against an accepted exec: wins $wins", ({ tid, result, wins }) => {
  const { handle, row, seal } = threadedProcess()
  const { outcome } = row.signals
  const thread = { tid, generation: handle.generation, admission: row.imageAdmission }
  seal()
  const claimed = claimThreadOutcome(outcome, result, thread)
  expect(claimed?.kind).toBe(wins ? result.kind : undefined)
  expect(readOutcome(outcome)?.kind).toBe(wins ? result.kind : undefined)
  const { kind } = readArbiter(arbiterOf(row))
  expect(kind).toBe(wins ? ArbiterState.EXITING : ArbiterState.EXECING)
})

// The seal takes the arbiter before it closes the epoch. An exit between the two yields as well.
test("another thread's exit yields to the exec from the moment it claims the arbiter", () => {
  const { handle, row, seal } = threadedProcess()
  const thread = { tid: 2, generation: handle.generation, admission: row.imageAdmission }
  let refusals = 0
  between(seal, () => {
    if (readArbiter(arbiterOf(row)).kind !== ArbiterState.EXECING) return
    if (!claimThreadOutcome(row.signals.outcome, EXITED, thread)) refusals++
  })
  expect(refusals).toBeGreaterThan(1)
  expect(readOutcome(row.signals.outcome)).toBeNull()
})

// The new image can fail before the process leaves the exec. Its exit must count.
test("the new image's exit ends the process while the exec is still accepted", () => {
  const { handle, row, seal } = threadedProcess()
  // A thread id other than the caller's, as when a secondary thread called exec.
  const thread = { tid: 2, generation: handle.generation + 1, admission: row.imageAdmission }
  seal()
  expect(claimThreadOutcome(row.signals.outcome, EXITED, thread)).toMatchObject(EXITED)
})
