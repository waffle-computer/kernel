import { expect, test } from "bun:test"
import {
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
} from "../memory/reservations.js"
import { installSharedControlAllocator } from "../memory/control.js"
import {
  CPU_MAIN_SLOT_WORDS,
  DIAGNOSTIC_POOL_BYTES,
  directoryBytes,
  HEADER_BYTES,
  JOB_WORDS,
  PROCESS_ARBITER,
  PROCESS_CONTEXT,
  PROCESS_CTTY,
  PROCESS_CPU,
  PROCESS_CHILD_CPU,
  PROCESS_EXEC_THREAD_CPU,
  PROCESS_CPU_FOLD_SEQ,
  PROCESS_CPU_MAIN,
  SECONDARY_CPU_POOL_BYTES,
  SLOT_CPU,
  PROCESS_MEMORY_PAGES,
  PROCESS_RUN_STATE,
  PROCESS_WORDS,
  PROCESS_THREAD_IDS,
} from "../proc/directory/admission.js"
import { MAX_PROCESS_THREADS } from "../core/control/thread-limits.js"
import { createDirectory } from "../proc/directory/state.js"

/** The default directory capacity a runtime root gets. */
const ROOT_CAPACITY = 1024

test("the process row includes run state, image context, linear memory, terminal, CPU time and secondary task ids", () => {
  expect(PROCESS_RUN_STATE).toBe(PROCESS_ARBITER + 1)
  expect(PROCESS_CONTEXT).toBe(PROCESS_ARBITER + 2)
  expect(PROCESS_MEMORY_PAGES).toBe(PROCESS_CONTEXT + 1)
  expect(PROCESS_CTTY).toBe(PROCESS_MEMORY_PAGES + 1)
  expect(PROCESS_CPU).toBe(PROCESS_CTTY + 1)
  expect(PROCESS_CHILD_CPU).toBe(PROCESS_CPU + 1)
  expect(PROCESS_EXEC_THREAD_CPU).toBe(PROCESS_CHILD_CPU + 1)
  expect(SLOT_CPU).toBe(PROCESS_EXEC_THREAD_CPU + 1)
  expect(PROCESS_THREAD_IDS).toBe(SLOT_CPU + 1)
  expect(PROCESS_CPU_FOLD_SEQ).toBe(PROCESS_THREAD_IDS + MAX_PROCESS_THREADS)
  expect(PROCESS_CPU_MAIN).toBe(PROCESS_CPU_FOLD_SEQ + 1)
  expect(PROCESS_WORDS).toBe(PROCESS_CPU_MAIN + CPU_MAIN_SLOT_WORDS)
  expect(PROCESS_CPU_FOLD_SEQ - PROCESS_THREAD_IDS).toBe(MAX_PROCESS_THREADS)
})

test("a root's directory is declared and charged at the width the row layout gives it", () => {
  const declared =
    HEADER_BYTES +
    ROOT_CAPACITY * (PROCESS_WORDS + JOB_WORDS) * 8 +
    SECONDARY_CPU_POOL_BYTES +
    DIAGNOSTIC_POOL_BYTES
  expect(declared).toBe(directoryBytes(ROOT_CAPACITY))
  // Per-row CPU fold seqlock, 48-byte main slot and diagnostic slot index, plus
  // directory-wide 4 KiB secondary CPU pool and 16-slot (131,328 B) diagnostic tail pool.
  expect(declared).toBe(1_364_280)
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
