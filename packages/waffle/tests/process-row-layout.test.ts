import { expect, test } from "bun:test"
import {
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
} from "../memory/reservations.js"
import { installSharedControlAllocator } from "../memory/control.js"
import {
  HEADER_BYTES,
  JOB_WORDS,
  PROCESS_ARBITER,
  PROCESS_CONTEXT,
  PROCESS_CTTY,
  PROCESS_USER_TICKS,
  PROCESS_CHILD_TICKS,
  SLOT_USER_TICKS,
  PROCESS_MEMORY_PAGES,
  PROCESS_RUN_STATE,
  PROCESS_WORDS,
  PROCESS_THREAD_IDS,
} from "../proc/directory/admission.js"
import { MAX_PROCESS_THREADS } from "../core/control/thread-limits.js"
import { createDirectory } from "../proc/directory/state.js"

/** The default directory capacity a runtime root gets. */
const ROOT_CAPACITY = 1024

test("the process row includes run state, image context, linear memory, terminal, CPU ticks and secondary task ids", () => {
  expect(PROCESS_RUN_STATE).toBe(PROCESS_ARBITER + 1)
  expect(PROCESS_CONTEXT).toBe(PROCESS_ARBITER + 2)
  expect(PROCESS_MEMORY_PAGES).toBe(PROCESS_CONTEXT + 1)
  expect(PROCESS_CTTY).toBe(PROCESS_MEMORY_PAGES + 1)
  expect(PROCESS_USER_TICKS).toBe(PROCESS_CTTY + 1)
  expect(PROCESS_CHILD_TICKS).toBe(PROCESS_USER_TICKS + 1)
  expect(SLOT_USER_TICKS).toBe(PROCESS_CHILD_TICKS + 1)
  expect(PROCESS_THREAD_IDS).toBe(SLOT_USER_TICKS + 1)
  expect(PROCESS_WORDS).toBe(PROCESS_THREAD_IDS + MAX_PROCESS_THREADS)
  expect(PROCESS_WORDS - PROCESS_THREAD_IDS).toBe(MAX_PROCESS_THREADS)
})

test("a root's directory is declared and charged at the width the row layout gives it", () => {
  const declared = HEADER_BYTES + ROOT_CAPACITY * (PROCESS_WORDS + JOB_WORDS) * 8
  // One eight-byte task id per secondary thread in each row: 32 ids cost 256 KiB per default root.
  expect(declared).toBe(9_551_912)
  checkBudget(declared, declared)
  checkBudget(declared, declared - 1)
})

function checkBudget(declared: number, budget: number) {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budget),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const restore = installSharedControlAllocator((length) =>
    reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
  )
  try {
    if (budget < declared) {
      expect(() => createDirectory(ROOT_CAPACITY)).toThrow(SharedMemoryAdmissionError)
      expect(reservations.snapshot().reservedBytes).toBe(0)
      return
    }
    const directory = createDirectory(ROOT_CAPACITY)
    expect(reservations.snapshot().reservedBytes).toBe(declared)
    expect(directory.growable).toBe(false)
    expect(directory.maxByteLength).toBe(declared)
    expect(directory.byteLength).toBe(declared)
    const charged = reservations
      .snapshot()
      .holders.filter((holder) => holder.label === "control")
      .reduce((sum, holder) => sum + holder.declaredBytes, 0)
    expect(charged).toBe(declared)
  } finally {
    restore()
    reservations.dispose()
  }
}
