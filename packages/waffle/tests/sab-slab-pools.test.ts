import { afterEach, describe, expect, test } from "bun:test"
import {
  bytes,
  declareSharedMemoryPlatform,
  PAGE_BYTES,
  pages,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  type CountedKinds,
} from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"

const BOUNDED_COUNTS: CountedKinds = {
  fixedBuffer: true,
  sharedMemory: true,
  privateMemory: false,
}

function countHoldersByState(
  ledger: SharedMemoryLedger,
  label: string,
  state: ChargeState,
  declaredBytes?: number,
): number {
  let count = 0
  for (const holder of ledger.snapshot().holders) {
    if (holder.label !== label || holder.state !== state) continue
    if (declaredBytes !== undefined && holder.declaredBytes !== declaredBytes) continue
    count++
  }
  return count
}

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn()
})

class TargetedFinalizer {
  private readonly pending = new Map<
    number,
    { readonly target: object; readonly receive: (id: number) => void }
  >()

  readonly factory = (receive: (id: number) => void) => ({
    register: (target: object, id: number) => {
      this.pending.set(id, { target, receive })
    },
  })

  fire(target: object): number {
    let fired = 0
    for (const [id, entry] of Array.from(this.pending.entries())) {
      if (entry.target !== target) continue
      this.pending.delete(id)
      entry.receive(id)
      fired++
    }
    return fired
  }

  fireAll(): number {
    let fired = 0
    for (const [id, entry] of Array.from(this.pending.entries())) {
      this.pending.delete(id)
      entry.receive(id)
      fired++
    }
    return fired
  }
}

function openBoundedLedger(budgetBytes: number) {
  const finalizer = new TargetedFinalizer()
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: BOUNDED_COUNTS,
  })
  const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
  const reservations = ledger.openRuntime(platform)
  cleanups.push(() => reservations.dispose())
  return { finalizer, platform, ledger, reservations }
}

describe("SAB Slice S3: ledger idle/reclaim eviction purity and invariants", () => {
  test("UNCOLLECTED_SHARE half-budget exhaustion blocks idle pool eviction until engine collects", () => {
    const budget = 400_000 // UNCOLLECTED_SHARE = 200,000 B
    const { finalizer, ledger, reservations } = openBoundedLedger(budget)

    // Release 150,000 B into uncollected (remaining UNCOLLECTED_SHARE allowance = 50,000 B).
    const prior = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(150_000),
    })
    reservations.release("control", prior)
    expect(ledger.snapshot().uncollectedBytes).toBe(150_000)

    // Hold 300,000 B live + 60,000 B idle slab (available = 40,000 B).
    const live = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(300_000),
    })
    const idleSlab = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(60_000),
    })
    const idleCharge = reservations.charge("control", idleSlab)!
    let evicted = 0
    expect(idleCharge.idle(() => evicted++)).toBe(true)

    // Requesting 80,000 B needs the 60,000 B slab, which exceeds remaining 50,000 B uncollected cap!
    expect(() =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(80_000) }),
    ).toThrow(SharedMemoryAdmissionError)
    expect(evicted).toBe(0)
    expect(idleCharge.charged).toBe(true)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle)).toBe(1)

    // Once GC collects the 150,000 B uncollected buffer, the same 80,000 B request evicts the slab cleanly.
    expect(finalizer.fire(prior)).toBe(1)
    expect(ledger.snapshot().uncollectedBytes).toBe(0)
    const next = reservations.buffer("control", { kind: "fixed-buffer", length: bytes(80_000) })
    expect(next.byteLength).toBe(80_000)
    expect(evicted).toBe(1)
    expect(idleCharge.charged).toBe(false)
    expect(live.byteLength).toBe(300_000)
  })

  test("mixed idle fixed memory-group (unproven: true) is never evicted alongside evictable idle pool slabs", () => {
    const budget = 8 * PAGE_BYTES // 512 KiB; UNCOLLECTED_SHARE = 256 KiB
    const { ledger, reservations } = openBoundedLedger(budget)

    // Create two distinct 2-page fixed memory groups before retiring so neither reuses the other.
    const unprovenGroup = reservations.groups.create({ kind: "fixed", pages: pages(2) }, null)
    const provenGroup = reservations.groups.create({ kind: "fixed", pages: pages(2) }, null)
    // Retire one with unmapped=false (ChargeState.Idle + unproven=true) and one proven without evict.
    reservations.groups.retire(unprovenGroup, false)
    reservations.groups.retire(provenGroup, true)

    // Add 2 evictable idle pool slabs of 1 page each (total reserved = 6 pages, available = 2 pages).
    const slabA = reservations.buffer("filesystem-root", {
      kind: "fixed-buffer",
      length: bytes(PAGE_BYTES),
    })
    const slabB = reservations.buffer("filesystem-slot-table", {
      kind: "fixed-buffer",
      length: bytes(PAGE_BYTES),
    })
    const evicted: string[] = []
    expect(reservations.charge("filesystem-root", slabA)!.idle(() => evicted.push("A"))).toBe(true)
    expect(reservations.charge("filesystem-slot-table", slabB)!.idle(() => evicted.push("B"))).toBe(
      true,
    )

    // Request 3 pages -> evicts ONLY slabA (1 page), leaving BOTH fixed memory groups untouched.
    const allocated = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(3 * PAGE_BYTES),
    })
    expect(allocated.byteLength).toBe(3 * PAGE_BYTES)
    expect(evicted).toEqual(["A"])
    expect(countHoldersByState(ledger, "memory-group", ChargeState.Idle)).toBe(2)

    // Requesting 3 more pages exceeds remaining available (0) + slabB (1 page): fixed memory groups
    // MUST NOT be evicted to make room, and slabB MUST NOT be partially evicted!
    expect(() =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(3 * PAGE_BYTES) }),
    ).toThrow(SharedMemoryAdmissionError)
    expect(evicted).toEqual(["A"])
    expect(countHoldersByState(ledger, "memory-group", ChargeState.Idle)).toBe(2)
    expect(countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Idle)).toBe(1)
  })
})
