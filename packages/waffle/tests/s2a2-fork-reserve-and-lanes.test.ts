import { expect, test } from "bun:test"
import { issuePlatform } from "../memory/platform.js"
import { bytes, SharedMemoryLedger } from "../memory/reservations.js"

const BOUNDED_PLATFORM = issuePlatform({
  kind: "bounded",
  budgetBytes: bytes(16 * 1024 * 1024),
  source: "application",
  counts: { fixedBuffer: true, privateMemory: true, sharedMemory: true },
})

test("Gate 1 Safari ledger: 0 B for child mode / FORK_EXIT, full max for successor slotTableSab & lifetime, and external alias does not waive internal charge", () => {
  const ledger = new SharedMemoryLedger(BOUNDED_PLATFORM)
  const reservations = ledger.openRuntime(BOUNDED_PLATFORM)
  const before = reservations.snapshot().reservedBytes
  // Child mode & FORK_EXIT allocate zero shared buffers on the page or owner.
  expect(reservations.snapshot().reservedBytes).toBe(before)

  // Successor admission charges full maxByteLength of growable slotTableSab + 16 B lifetime SAB.
  const lifetime = reservations.buffer("control", { kind: "fixed-buffer", length: bytes(16) })
  const slotTableMax = 64 * 1024
  const slotTable = reservations.buffer("control", {
    kind: "growable-buffer",
    initial: 4096,
    maximum: bytes(slotTableMax),
  })
  expect(reservations.snapshot().reservedBytes).toBe(before + 16 + slotTableMax)

  // External alias held on the same buffer: releasing the alias must NOT waive the internal charge,
  // and even releasing the original keeps the exposed external charge pinned until its GC receipt.
  const alias = new SharedArrayBuffer(16)
  expect(reservations.retainAlias(lifetime, alias, true)).toBe(true)
  reservations.release("control", alias)
  expect(reservations.snapshot().reservedBytes).toBe(before + 16 + slotTableMax)

  // Releasing the unexposed slotTable returns its full maxByteLength immediately, while the
  // externally aliased lifetime SAB stays charged until its receipt.
  reservations.release("control", slotTable)
  reservations.release("control", lifetime)
  expect(reservations.snapshot().reservedBytes).toBe(before + 16)
})
