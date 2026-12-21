import { afterEach, describe, expect, test } from "bun:test"
import {
  ImageHolder,
  type ProcessOwnerHost,
  type ProcessOwnerHostOptions,
} from "../browser/process-broker/process-owner.js"
import { TerminalOutputs } from "../browser/process-broker/terminal-outputs.js"
import { createSharedFilesystemWith, type SharedFilesystem } from "../browser/shared-fs.js"
import { ownCells, SPARE_LANES } from "../browser/shared-fs-lanes.js"
import {
  attachTerminalOutput,
  TERMINAL_ORDER_BYTES,
  TERMINAL_OUTPUT_BUFFER_BYTES,
} from "../browser/terminal-output.js"
import { retainOwnerSlots } from "../core/control/owner-slots.js"
import { DIRECTORY_OFD_BYTES } from "../core/open-file.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  PAGE_BYTES,
  pages,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  type CountedKinds,
  type ProcessPlan,
} from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import { IdleSlabPool, SLAB_POOL_IDLE_MS, type SlabPoolClock } from "../memory/slab-pool.js"
import {
  OWNER_BODY_INITIAL_BYTES,
  OWNER_BODY_MAX_BYTES,
  OWNER_LANE_BYTES,
  OwnerRequestLane,
} from "../proc/owner/lane.js"
import { PipePublicationRegistry } from "../proc/pipes.js"
import { ProcessTable } from "../proc/table.js"
import { ProcessExitKind, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { createRuntime } from "../runtime.js"
import { VFS_LANE_BYTES, VFS_SLOT_TABLE_BYTES } from "../vfs/runtime-bridge.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { InProcessOwnerWorker, ownerHostOver } from "./owner-page-helpers.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

const BOUNDED_COUNTS: CountedKinds = {
  fixedBuffer: true,
  sharedMemory: true,
  privateMemory: false,
}
const GUEST_AREA_BYTES = OWNER_LANE_BYTES + OWNER_BODY_MAX_BYTES
const GUEST_BODY_POOL_LIMIT = 32_768
const CHURN_TEST_TIMEOUT_MS = 60_000
const SENTINEL_BYTE = 0x5a
const TERMINAL_HEADER_ARMED_WORD = 3
const TERMINAL_HEADER_WORDS = 8
const TERMINAL_HEADER_BYTES = TERMINAL_HEADER_WORDS * Int32Array.BYTES_PER_ELEMENT
const DECODER = new TextDecoder()

interface ScheduledTimer {
  readonly at: number
  readonly fire: () => void
  cancelled: boolean
}

function createInspectableClock() {
  let now = 0
  const all: ScheduledTimer[] = []
  const clock: SlabPoolClock = {
    after(ms, fire) {
      const entry: ScheduledTimer = { at: now + ms, fire, cancelled: false }
      all.push(entry)
      return () => {
        entry.cancelled = true
      }
    },
  }
  const advance = (ms: number): void => {
    now += ms
    for (const entry of all) {
      if (entry.cancelled || entry.at > now) continue
      entry.cancelled = true
      entry.fire()
    }
  }
  const activeCount = (): number => all.filter((entry) => !entry.cancelled).length
  return { clock, all, advance, activeCount }
}

function makePlan(guestPages: number): ProcessPlan {
  return {
    pid: 1,
    executable: "s3-probe",
    guest: {
      kind: "declared",
      memories: [
        {
          kind: "shared",
          origin: "imported",
          initialPages: pages(1),
          maximumPages: pages(guestPages),
        },
      ],
    },
    group: "none",
    connection: false,
    controls: false,
  }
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

function assertAllZero(buffer: SharedArrayBuffer, offset = 0): void {
  const view = new Uint8Array(buffer, offset, buffer.byteLength - offset)
  for (let i = 0; i < view.length; i++) {
    if (view[i] !== 0) throw new Error(`expected zero byte at offset ${offset + i}, got ${view[i]}`)
  }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(5)
  }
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

function setupChargedOwner(options?: {
  readonly budgetBytes?: number
  readonly isPrivate?: () => boolean
  readonly areaPoolClock?: SlabPoolClock
  readonly overrides?: Partial<ProcessOwnerHostOptions>
}) {
  const { finalizer, ledger, reservations } = openBoundedLedger(
    options?.budgetBytes ?? 8 * 1024 * 1024,
  )
  const worker = new InProcessOwnerWorker()
  const host = ownerHostOver(worker, {
    allocate: (length) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    allocateGrowable: (initial, maximum) =>
      reservations.buffer("control", {
        kind: "growable-buffer",
        initial,
        maximum: bytes(maximum),
      }),
    release: (buffer) => reservations.release("control", buffer),
    charge: (buffer) => reservations.charge("control", buffer),
    ...(options?.isPrivate ? { isPrivate: options.isPrivate } : {}),
    ...(options?.areaPoolClock ? { areaPoolClock: options.areaPoolClock } : {}),
    ...options?.overrides,
  })
  cleanups.push(() => host.dispose())
  const rootTransport = createWorkerProcessTransport({ capacity: 16 })
  rootTransport.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const rootFs = createTestVfsIdentity()
  const rootKey = host.registerRoot(rootTransport, rootFs)
  return { finalizer, ledger, reservations, worker, host, rootTransport, rootFs, rootKey }
}

async function retireGuestImage(host: ProcessOwnerHost, key: number, proven = true): Promise<void> {
  const ack = host.retireImage(key)
  host.imageStopped(key, proven)
  if (ack) await ack
  await flushMicrotasks()
}

function createMemoryFilesystem(options?: {
  readonly budgetBytes?: number
  readonly poolClock?: SlabPoolClock
  readonly embedderKernel?: boolean
}) {
  const { finalizer, ledger, reservations } = openBoundedLedger(
    options?.budgetBytes ?? 16 * 1024 * 1024,
  )
  const Kernel = kernelWorkerClass()
  const kernel = new Kernel()
  const fsOptions = { storage: "memory" as const, worker: () => kernel as unknown as Worker }
  const fs: SharedFilesystem = createSharedFilesystemWith(
    fsOptions,
    options?.poolClock ? { poolClock: options.poolClock } : {},
    reservations,
    options?.embedderKernel ?? false,
  )
  cleanups.push(async () => {
    await fs.dispose()
  })
  return { finalizer, ledger, reservations, kernel, fs }
}

describe("SAB Slice S3: ledger idle/reclaim eviction purity and invariants", () => {
  test("check() performs zero eviction side effects and 1 byte short causes zero partial eviction", () => {
    const budget = 300_000
    const { ledger, reservations } = openBoundedLedger(budget)
    // Reserve 160,000 B live + two 65,568 B idle pool slabs (total reserved = 291,136 B, avail = 8,864 B).
    const pinned = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(160_000),
    })
    const slab1 = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(TERMINAL_OUTPUT_BUFFER_BYTES),
    })
    const slab2 = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(TERMINAL_OUTPUT_BUFFER_BYTES),
    })
    const charge1 = reservations.charge("control", slab1)!
    const charge2 = reservations.charge("control", slab2)!
    const evictions: number[] = []
    expect(charge1.idle(() => evictions.push(1))).toBe(true)
    expect(charge2.idle(() => evictions.push(2))).toBe(true)
    expect(ledger.snapshot().reservedBytes).toBe(160_000 + 2 * TERMINAL_OUTPUT_BUFFER_BYTES)

    // 1. check() requiring eviction of both idle slabs succeeds with ZERO side effects.
    const fitsPlan = makePlan(2) // 131,072 B <= 8,864 + 131,136 = 140,000 B (and 131,136 <= 150,000 UNCOLLECTED_SHARE)
    expect(reservations.check(fitsPlan)).toEqual({ kind: "admitted" })
    expect(evictions).toEqual([])
    expect(ledger.snapshot().uncollectedBytes).toBe(0)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle)).toBe(2)

    // 2. 1 byte short of total available + both idle slabs (140,001 B) refuses with ZERO partial eviction.
    const oneByteShort = 8_864 + 2 * TERMINAL_OUTPUT_BUFFER_BYTES + 1
    expect(() =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(oneByteShort) }),
    ).toThrow(SharedMemoryAdmissionError)
    expect(evictions).toEqual([])
    expect(ledger.snapshot().uncollectedBytes).toBe(0)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle)).toBe(2)
    expect(charge1.charged).toBe(true)
    expect(charge2.charged).toBe(true)

    // 3. Exact capacity allocation commits oldest-first eviction for only what is needed.
    const demand = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(70_000),
    })
    expect(demand.byteLength).toBe(70_000)
    expect(evictions).toEqual([1])
    expect(charge1.charged).toBe(false)
    expect(charge1.reclaim()).toBe(false)
    expect(charge2.charged).toBe(true)
    expect(charge2.reclaim()).toBe(true)
    expect(ledger.snapshot().uncollectedBytes).toBe(TERMINAL_OUTPUT_BUFFER_BYTES)
    expect(pinned.byteLength).toBe(160_000)
  })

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

  test("indivisible multi-buffer guest owner-area eviction counts combined bytes and evicts both together", () => {
    const budget = 400_000 // UNCOLLECTED_SHARE = 200,000 B
    const { finalizer, ledger, reservations } = openBoundedLedger(budget)

    // Pre-fill uncollected so remaining allowance is 1 byte SHORT of GUEST_AREA_BYTES (131,096 B).
    const priorBytes = 200_000 - (GUEST_AREA_BYTES - 1)
    const prior = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(priorBytes),
    })
    reservations.release("control", prior)
    expect(ledger.snapshot().uncollectedBytes).toBe(priorBytes)

    // Allocate a two-buffer guest area (24 B + 131,072 B) + filler leaving 100 B available.
    const lane = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(OWNER_LANE_BYTES),
    })
    const body = reservations.buffer("control", {
      kind: "growable-buffer",
      initial: OWNER_BODY_INITIAL_BYTES,
      maximum: bytes(OWNER_BODY_MAX_BYTES),
    })
    const filler = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(budget - GUEST_AREA_BYTES - 100),
    })
    const laneCharge = reservations.charge("control", lane)!
    const bodyCharge = reservations.charge("control", body)!
    let evictCalls = 0
    const evict = () => {
      evictCalls++
    }
    expect(laneCharge.idle(evict)).toBe(true)
    expect(bodyCharge.idle(evict)).toBe(true)

    // Requesting 124 B (needs 24 B!) must NOT split off the 24 B lane because combined 131,096 B > allowed!
    expect(() =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(124) }),
    ).toThrow(SharedMemoryAdmissionError)
    expect(evictCalls).toBe(0)
    expect(laneCharge.charged).toBe(true)
    expect(bodyCharge.charged).toBe(true)

    // Collect prior uncollected bytes -> allowed rises to 200,000 B >= 131,096 B -> evicts BOTH together once!
    expect(finalizer.fire(prior)).toBe(1)
    const needed = reservations.buffer("control", { kind: "fixed-buffer", length: bytes(124) })
    expect(needed.byteLength).toBe(124)
    expect(evictCalls).toBe(1)
    expect(laneCharge.charged).toBe(false)
    expect(bodyCharge.charged).toBe(false)
    expect(ledger.snapshot().uncollectedBytes).toBe(GUEST_AREA_BYTES)
    expect(filler.byteLength).toBe(budget - GUEST_AREA_BYTES - 100)
  })

  test("disposeRuntime scopes eviction strictly to the owning runtime and refuses post-dispose idle()", () => {
    const finalizer = new TargetedFinalizer()
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(4 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
    const rt1 = ledger.openRuntime(platform)
    const rt2 = ledger.openRuntime(platform)
    cleanups.push(() => {
      rt1.dispose()
      rt2.dispose()
    })

    const rt1Buf = rt1.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(TERMINAL_OUTPUT_BUFFER_BYTES),
    })
    const rt1Late = rt1.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(TERMINAL_OUTPUT_BUFFER_BYTES),
    })
    const rt2Buf = rt2.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(TERMINAL_OUTPUT_BUFFER_BYTES),
    })
    const rt1Charge = rt1.charge("control", rt1Buf)!
    const rt1LateCharge = rt1.charge("control", rt1Late)!
    const rt2Charge = rt2.charge("control", rt2Buf)!
    rt1LateCharge.defer()

    let rt1Evicted = 0
    let rt2Evicted = 0
    expect(rt1Charge.idle(() => rt1Evicted++)).toBe(true)
    expect(rt2Charge.idle(() => rt2Evicted++)).toBe(true)

    // Dispose rt1: ONLY rt1's idle slab evicts and refunds; rt2's stays Idle and untouched!
    rt1.dispose()
    expect(rt1Evicted).toBe(1)
    expect(rt2Evicted).toBe(0)
    expect(rt1Charge.charged).toBe(false)
    expect(rt2Charge.charged).toBe(true)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle)).toBe(1)

    // Late proof on rt1 after disposal MUST refuse idle() and still release cleanly.
    rt1LateCharge.undefer()
    expect(rt1LateCharge.idle(() => rt1Evicted++)).toBe(false)
    rt1LateCharge.release()
    expect(rt1LateCharge.charged).toBe(false)
    expect(rt2Charge.reclaim()).toBe(true)
  })

  test("mixed slab sizes admit regardless of registration order with pure check() and zero partial eviction", () => {
    const budget = 300_000
    const liveBytes = budget - TERMINAL_OUTPUT_BUFFER_BYTES - GUEST_AREA_BYTES // 103,336 B
    const twoPages = 2 * PAGE_BYTES // 131,072 B

    for (const order of [
      ["ring", "pair"],
      ["pair", "ring"],
    ] as const) {
      const { ledger, reservations } = openBoundedLedger(budget)
      const pinned = reservations.buffer("control", {
        kind: "fixed-buffer",
        length: bytes(liveBytes),
      })
      const evicted: string[] = []
      let ringCharge!: ReturnType<typeof reservations.charge>
      let laneCharge!: ReturnType<typeof reservations.charge>
      let bodyCharge!: ReturnType<typeof reservations.charge>
      for (const kind of order) {
        if (kind === "ring") {
          const ring = reservations.buffer("control", {
            kind: "fixed-buffer",
            length: bytes(TERMINAL_OUTPUT_BUFFER_BYTES),
          })
          ringCharge = reservations.charge("control", ring)!
          expect(ringCharge.idle(() => evicted.push("ring"))).toBe(true)
        } else {
          const lane = reservations.buffer("control", {
            kind: "fixed-buffer",
            length: bytes(OWNER_LANE_BYTES),
          })
          const body = reservations.buffer("control", {
            kind: "growable-buffer",
            initial: OWNER_BODY_INITIAL_BYTES,
            maximum: bytes(OWNER_BODY_MAX_BYTES),
          })
          laneCharge = reservations.charge("control", lane)!
          bodyCharge = reservations.charge("control", body)!
          const evictPair = () => {
            evicted.push("pair")
          }
          expect(laneCharge.idle(evictPair)).toBe(true)
          expect(bodyCharge.idle(evictPair)).toBe(true)
        }
      }
      expect(ledger.snapshot().reservedBytes).toBe(budget)
      expect(ledger.snapshot().uncollectedBytes).toBe(0)

      // Pure check() succeeds in BOTH orders without evicting anything.
      expect(reservations.check(makePlan(2))).toEqual({ kind: "admitted" })
      expect(evicted).toEqual([])
      expect(ledger.snapshot().uncollectedBytes).toBe(0)

      // 1 byte past the guest pair (131,097 B) cannot fit under UNCOLLECTED_SHARE (150,000 B): zero partial eviction.
      expect(() =>
        reservations.buffer("control", {
          kind: "fixed-buffer",
          length: bytes(GUEST_AREA_BYTES + 1),
        }),
      ).toThrow(SharedMemoryAdmissionError)
      expect(evicted).toEqual([])
      expect(ledger.snapshot().uncollectedBytes).toBe(0)
      expect(ringCharge!.charged).toBe(true)
      expect(laneCharge!.charged).toBe(true)
      expect(bodyCharge!.charged).toBe(true)

      // admit() succeeds in BOTH orders by evicting ONLY the guest pair, leaving the ring Idle.
      const ticket = reservations.admit(makePlan(2))
      expect(evicted).toEqual(["pair"])
      expect(laneCharge!.charged).toBe(false)
      expect(bodyCharge!.charged).toBe(false)
      expect(ringCharge!.charged).toBe(true)
      expect(ledger.snapshot().uncollectedBytes).toBe(GUEST_AREA_BYTES)
      expect(ledger.snapshot().reservedBytes).toBe(
        liveBytes + TERMINAL_OUTPUT_BUFFER_BYTES + twoPages,
      )
      ticket.abort()
      expect(pinned.byteLength).toBe(liveBytes)
    }

    // Multi-candidate subset: smaller older blocker (50,000 B) must not block two later 70,000 B slabs (140,000 B <= 150,000 B).
    const multi = openBoundedLedger(300_000)
    const live = multi.reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(110_000),
    })
    const sizes = [50_000, 70_000, 70_000]
    const evictedSizes: number[] = []
    for (const size of sizes) {
      const buf = multi.reservations.buffer("control", {
        kind: "fixed-buffer",
        length: bytes(size),
      })
      expect(multi.reservations.charge("control", buf)!.idle(() => evictedSizes.push(size))).toBe(
        true,
      )
    }
    const granted = multi.reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(140_000),
    })
    expect(granted.byteLength).toBe(140_000)
    expect(evictedSizes).toEqual([70_000, 70_000])
    expect(live.byteLength).toBe(110_000)
  })

  test("deferring a member of an idle pair never splits the pair or refunds a held charge in either order", () => {
    // Order A: idle pair -> defer body -> 24 B request must not evict lane alone; undefer()+release() returns both.
    const clockA = createInspectableClock()
    const orderA = openBoundedLedger(GUEST_AREA_BYTES)
    const laneA = orderA.reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(OWNER_LANE_BYTES),
    })
    const bodyA = orderA.reservations.buffer("control", {
      kind: "growable-buffer",
      initial: OWNER_BODY_INITIAL_BYTES,
      maximum: bytes(OWNER_BODY_MAX_BYTES),
    })
    const laneChargeA = orderA.reservations.charge("control", laneA)!
    const bodyChargeA = orderA.reservations.charge("control", bodyA)!
    const poolA = new IdleSlabPool<{
      readonly lane: SharedArrayBuffer
      readonly body: SharedArrayBuffer
    }>({
      capacity: 4,
      clock: clockA.clock,
    })
    expect(poolA.offer({ lane: laneA, body: bodyA }, [laneChargeA, bodyChargeA], () => {})).toBe(
      true,
    )
    expect(poolA.size).toBe(1)
    expect(clockA.activeCount()).toBe(1)

    bodyChargeA.defer()
    expect(poolA.size).toBe(0)
    expect(clockA.activeCount()).toBe(0)
    expect(countHoldersByState(orderA.ledger, "control", ChargeState.Idle)).toBe(0)
    expect(laneChargeA.charged).toBe(true)
    expect(bodyChargeA.charged).toBe(true)

    // Full budget + 24 B request MUST NOT evict the lane alone.
    expect(() =>
      orderA.reservations.buffer("control", {
        kind: "fixed-buffer",
        length: bytes(OWNER_LANE_BYTES),
      }),
    ).toThrow(SharedMemoryAdmissionError)
    expect(laneChargeA.charged).toBe(true)
    expect(bodyChargeA.charged).toBe(true)

    // Undefer + release cleanly returns both members of the pair.
    bodyChargeA.undefer()
    bodyChargeA.release()
    laneChargeA.release()
    expect(bodyChargeA.charged).toBe(false)
    expect(laneChargeA.charged).toBe(false)
    expect(orderA.ledger.snapshot().reservedBytes).toBe(0)

    // Order B: defer body BEFORE offer() -> failed offer preserves the held charge (open AND full pool).
    const orderB = openBoundedLedger(4 * GUEST_AREA_BYTES)
    const laneB = orderB.reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(OWNER_LANE_BYTES),
    })
    const bodyB = orderB.reservations.buffer("control", {
      kind: "growable-buffer",
      initial: OWNER_BODY_INITIAL_BYTES,
      maximum: bytes(OWNER_BODY_MAX_BYTES),
    })
    const laneChargeB = orderB.reservations.charge("control", laneB)!
    const bodyChargeB = orderB.reservations.charge("control", bodyB)!
    bodyChargeB.defer()

    let zeroCalls = 0
    const openPool = new IdleSlabPool<{
      readonly lane: SharedArrayBuffer
      readonly body: SharedArrayBuffer
    }>({
      capacity: 4,
    })
    expect(
      openPool.offer({ lane: laneB, body: bodyB }, [laneChargeB, bodyChargeB], () => {
        zeroCalls++
      }),
    ).toBe(false)
    expect(zeroCalls).toBe(0)
    expect(openPool.size).toBe(0)
    expect(bodyChargeB.charged).toBe(true)
    expect(bodyChargeB.deferred).toBe(true)
    expect(laneChargeB.charged).toBe(true)
    // Full pool also preserves active deferral without refunding early.
    const fullPool = new IdleSlabPool<{
      readonly lane: SharedArrayBuffer
      readonly body: SharedArrayBuffer
    }>({
      capacity: 0,
    })
    expect(fullPool.offer({ lane: laneB, body: bodyB }, [laneChargeB, bodyChargeB], () => {})).toBe(
      false,
    )
    expect(bodyChargeB.charged).toBe(true)
    expect(bodyChargeB.deferred).toBe(true)
    expect(laneChargeB.charged).toBe(true)

    // Deferral remains active across synthetic finalization until explicit undefer() + release().
    expect(orderB.finalizer.fire(bodyB)).toBe(1)
    expect(bodyChargeB.charged).toBe(true)
    bodyChargeB.undefer()
    bodyChargeB.release()
    laneChargeB.release()
    expect(bodyChargeB.charged).toBe(false)
    expect(laneChargeB.charged).toBe(false)
    expect(orderB.ledger.snapshot().reservedBytes).toBe(0)
  })
})

describe("SAB Slice S3: Pool 1 — Filesystem spares (cap 8, zeroing, separate cell release, expiry)", () => {
  test("zeroes sentinel patterns on recycle, releases old filesystem-cells separately, and caps at 8", async () => {
    const { ledger, reservations, fs } = createMemoryFilesystem()
    await fs.ready()

    const first = fs.createPrivateIdentity()
    const conn1 = fs.connect(first)
    cleanups.push(() => conn1.port.close())
    await fs.drain()

    const firstCells = ownCells(first).map((cell) => reservations.charge("filesystem-cell", cell)!)
    expect(firstCells.every((c) => c.charged)).toBe(true)

    // Write sentinel patterns into both lane payload and slot table.
    new Uint8Array(first.sab, 256, VFS_LANE_BYTES - 256).fill(SENTINEL_BYTE)
    new Uint8Array(first.slotTable, 0, VFS_SLOT_TABLE_BYTES).fill(SENTINEL_BYTE)

    // Retain owner slots hold to verify afterSlotDrop delays slot-table recycling until owner drops.
    const dropOwnerSlots = fs[retainOwnerSlots](first.contextKey)
    await fs.reapProcess(first)
    fs.releaseLanes(first, true)
    await flushMicrotasks()

    // Lane recycled immediately on kernel release, while slot table & old cells wait for owner drop!
    expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Idle)).toBe(1)
    expect(countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Idle)).toBe(0)
    expect(firstCells.every((c) => c.charged)).toBe(true)

    // Owner drops slot table -> old cells release immediately and slot table zeros & enters Idle pool!
    dropOwnerSlots(true)
    expect(firstCells.every((c) => !c.charged)).toBe(true)
    expect(countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Idle)).toBe(1)
    assertAllZero(first.sab)
    assertAllZero(first.slotTable)

    // Next private identity reuses BOTH exact SABs zeroed and pairs with fresh filesystem-cell charges.
    const second = fs.createPrivateIdentity()
    expect(second.sab).toBe(first.sab)
    expect(second.slotTable).toBe(first.slotTable)
    assertAllZero(second.sab, 256)
    assertAllZero(second.slotTable)
    for (const cell of ownCells(second)) {
      expect(ownCells(first)).not.toContain(cell)
      expect(reservations.ownsBuffer("filesystem-cell", cell)).toBe(true)
    }

    // Reap + release 10 concurrent contexts -> cap stays strictly at SPARE_LANES (8), 2 excess release.
    const batch = [second]
    for (let i = 1; i < SPARE_LANES + 2; i++) batch.push(fs.createPrivateIdentity())
    for (const id of batch) {
      const conn = fs.connect(id)
      cleanups.push(() => conn.port.close())
    }
    await fs.drain()
    for (const id of batch) {
      await fs.reapProcess(id)
      fs.releaseLanes(id, true)
    }
    await flushMicrotasks()
    expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Idle)).toBe(SPARE_LANES)
    expect(countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Idle)).toBe(SPARE_LANES)
  })

  test("withheld proof, unproven stop, exposed process, and embedder kernel never enter filesystem pools", async () => {
    const { ledger, fs } = createMemoryFilesystem()
    await fs.ready()

    const withheld = fs.createPrivateIdentity()
    const unproven = fs.createPrivateIdentity()
    const exposed = fs.createPrivateIdentity()
    for (const id of [withheld, unproven, exposed]) {
      const conn = fs.connect(id)
      cleanups.push(() => conn.port.close())
    }
    fs.exposeProcess(exposed.contextKey)
    await fs.drain()
    for (const id of [withheld, unproven, exposed]) await fs.reapProcess(id)

    fs.releaseLanes(unproven, false)
    fs.releaseLanes(exposed, true)
    await flushMicrotasks()
    expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Idle)).toBe(0)
    expect(countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Idle)).toBe(0)
    expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Debt)).toBe(1)
    expect(countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Debt)).toBe(1)

    // Embedder kernel posted lanes never enter pools either.
    const embed = createMemoryFilesystem({ embedderKernel: true })
    await embed.fs.ready()
    const posted = embed.fs.createPrivateIdentity()
    const postedConn = embed.fs.connect(posted)
    cleanups.push(() => postedConn.port.close())
    await embed.fs.drain()
    await embed.fs.reapProcess(posted)
    embed.fs.releaseLanes(posted, true)
    await flushMicrotasks()
    expect(countHoldersByState(embed.ledger, "filesystem-root", ChargeState.Idle)).toBe(0)
    expect(countHoldersByState(embed.ledger, "filesystem-slot-table", ChargeState.Idle)).toBe(0)
  })

  test("30 s expiry releases idle filesystem spares, stale callbacks are ignored, and late post-dispose proofs never pool", async () => {
    const timer = createInspectableClock()
    const { ledger, fs } = createMemoryFilesystem({ poolClock: timer.clock })
    await fs.ready()

    // Pool one identity, then check it out before 30 s and fire the stale timer callback manually.
    const id1 = fs.createPrivateIdentity()
    const conn1 = fs.connect(id1)
    cleanups.push(() => conn1.port.close())
    await fs.drain()
    await fs.reapProcess(id1)
    fs.releaseLanes(id1, true)
    await flushMicrotasks()
    expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Idle)).toBe(1)
    const scheduled = timer.all.slice()
    expect(scheduled.length).toBe(2)

    const id2 = fs.createPrivateIdentity()
    expect(id2.sab).toBe(id1.sab)
    expect(id2.slotTable).toBe(id1.slotTable)
    expect(timer.activeCount()).toBe(0)
    // Firing stale callbacks after checkout MUST NOT release id2's live lane or slot table.
    for (const entry of scheduled) entry.fire()
    expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Live)).toBe(2) // root + id2
    expect(countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Live)).toBe(2)

    // Return id2 to the pool and advance 30 s -> expires and releases cleanly.
    const conn2 = fs.connect(id2)
    cleanups.push(() => conn2.port.close())
    await fs.drain()
    await fs.reapProcess(id2)
    fs.releaseLanes(id2, true)
    await flushMicrotasks()
    expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Idle)).toBe(1)
    timer.advance(SLAB_POOL_IDLE_MS)
    expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Idle)).toBe(0)
    expect(countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Idle)).toBe(0)

    // Hold a live identity across fs.dispose(), then deliver late positive proof -> never repopulates pool.
    const late = fs.createPrivateIdentity()
    const connLate = fs.connect(late)
    cleanups.push(() => connLate.port.close())
    await fs.drain()
    await fs.reapProcess(late)
    await fs.dispose()
    fs.releaseLanes(late, true)
    await flushMicrotasks()
    expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Idle)).toBe(0)
    expect(countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Idle)).toBe(0)
  })
})

describe("SAB Slice S3: Pool 2 — Guest owner areas (cap 8, <= 32 KiB zeroed, COMMAND excluded, joins)", () => {
  test("zeroes initial and <= 32 KiB grown guest areas, skips > 32 KiB bodies, caps at 8, and excludes COMMAND", async () => {
    const { ledger, host, rootTransport, rootFs, rootKey } = setupChargedOwner()

    // 1. Register GUEST, grow body to exactly 32 KiB, fill lane words (leaving ANNOUNCED word 4 at 0
    // so AttachmentJoins does not wait on phantom notices) & full body with sentinels, retire & reuse.
    const g1 = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST)
    g1.channel.body.grow(GUEST_BODY_POOL_LIMIT)
    new Uint8Array(g1.channel.lane, 0, 16).fill(SENTINEL_BYTE)
    new Uint8Array(g1.channel.lane, 20, 4).fill(SENTINEL_BYTE)
    new Uint8Array(g1.channel.body, 0, g1.channel.body.byteLength).fill(SENTINEL_BYTE)
    await retireGuestImage(host, g1.key, true)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(1)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(1)

    const g2 = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST)
    expect(g2.channel.lane).toBe(g1.channel.lane)
    expect(g2.channel.body).toBe(g1.channel.body)
    expect(g2.channel.body.byteLength).toBe(GUEST_BODY_POOL_LIMIT)
    assertAllZero(g2.channel.lane)
    assertAllZero(g2.channel.body)

    // 2. Grow body past 32 KiB -> MUST NOT pool on retirement (released immediately).
    g2.channel.body.grow(GUEST_BODY_POOL_LIMIT + 4_096)
    await retireGuestImage(host, g2.key, true)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(0)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(0)

    const g3 = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST)
    expect(g3.channel.lane).not.toBe(g2.channel.lane)
    expect(g3.channel.body.byteLength).toBe(OWNER_BODY_INITIAL_BYTES)

    // 3. COMMAND area is strictly excluded from pooling (never enters pool, never reused).
    const cmd = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.COMMAND)
    const cmdAck = host.retireImage(cmd.key)
    if (cmdAck) await cmdAck
    await flushMicrotasks()
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(0)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(0)
    const nextCmd = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.COMMAND)
    expect(nextCmd.channel.lane).not.toBe(cmd.channel.lane)
    expect(nextCmd.channel.body).not.toBe(cmd.channel.body)
    const nextCmdAck = host.retireImage(nextCmd.key)
    if (nextCmdAck) await nextCmdAck

    // 4. Cap 8: retire 10 concurrent GUEST areas -> at most 8 stay Idle, 2 excess release.
    const batch = [g3]
    for (let i = 1; i < 10; i++) {
      batch.push(host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST))
    }
    for (const img of batch) await retireGuestImage(host, img.key, true)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(8)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(8)
  })

  test("preserves joins release gate, excludes unproven/exposed areas, expires at 30 s, and ignores post-dispose proofs", async () => {
    const timer = createInspectableClock()
    const { ledger, reservations, host, rootTransport, rootFs, rootKey } = setupChargedOwner({
      areaPoolClock: timer.clock,
    })

    // 1. Held counted pipe notice keeps joins open: area MUST stay Live until join releases!
    const joined = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST)
    new OwnerRequestLane(
      { lane: joined.channel.lane, body: joined.channel.body },
      joined.channel.doorbell,
    ).announce()
    await retireGuestImage(host, joined.key, true)
    expect(host.joins.has(joined.key)).toBe(true)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(0)
    // Now release join -> lane & body zero and enter pool!
    host.joins.terminated(joined.key)
    await waitFor(() => !host.joins.has(joined.key), "guest join release")
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(1)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(1)

    // 2. Stale timer callback after checkout does not release live area; 30 s idle expiry does.
    const scheduled = timer.all.slice()
    const reused = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST)
    expect(reused.channel.lane).toBe(joined.channel.lane)
    assertAllZero(reused.channel.lane)
    assertAllZero(reused.channel.body)
    for (const entry of scheduled) entry.fire()
    expect(reservations.ownsBuffer("control", reused.channel.lane)).toBe(true)
    expect(reservations.ownsBuffer("control", reused.channel.body)).toBe(true)
    await retireGuestImage(host, reused.key, true)
    timer.advance(SLAB_POOL_IDLE_MS)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(0)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(0)

    // 3. Unproven stop and exposed buffer never enter pool.
    const unproven = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST)
    await retireGuestImage(host, unproven.key, false)
    const exposed = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST)
    reservations.expose(exposed.channel.lane)
    await retireGuestImage(host, exposed.key, true)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(0)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(0)

    // 4. Late physical exit after host.dispose() never repopulates pool.
    const late = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST)
    const lateAck = host.retireImage(late.key)
    if (lateAck) await lateAck
    host.dispose()
    host.imageStopped(late.key, true)
    await flushMicrotasks()
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(0)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(0)

    // 5. Non-private owner (`isPrivate: () => false`) never pools guest areas and keeps both charges held.
    const nonPrivate = setupChargedOwner({ isPrivate: () => false })
    const np = nonPrivate.host.registerImage(
      nonPrivate.rootKey,
      nonPrivate.rootTransport,
      nonPrivate.rootFs,
      ImageHolder.GUEST,
    )
    const npLaneCharge = nonPrivate.reservations.charge("control", np.channel.lane)!
    const npBodyCharge = nonPrivate.reservations.charge("control", np.channel.body)!
    await retireGuestImage(nonPrivate.host, np.key, true)
    expect(
      countHoldersByState(nonPrivate.ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES),
    ).toBe(0)
    expect(
      countHoldersByState(nonPrivate.ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES),
    ).toBe(0)
    expect(npLaneCharge.charged).toBe(true)
    expect(npBodyCharge.charged).toBe(true)
  })

  test("exposed guest areas stay charged until finalization for both initial non-private and late exposeAreas()", async () => {
    const verifyExposedLifetime = async (lateHandout: boolean) => {
      const env = setupChargedOwner(lateHandout ? {} : { isPrivate: () => false })
      if (lateHandout) {
        // Pre-populate one pooled idle guest area so late exposeAreas() must flush it too.
        const prior = env.host.registerImage(
          env.rootKey,
          env.rootTransport,
          env.rootFs,
          ImageHolder.GUEST,
        )
        await retireGuestImage(env.host, prior.key, true)
        expect(countHoldersByState(env.ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(
          1,
        )
      }

      const active = env.host.registerImage(
        env.rootKey,
        env.rootTransport,
        env.rootFs,
        ImageHolder.GUEST,
      )
      const laneCharge = env.reservations.charge("control", active.channel.lane)!
      const bodyCharge = env.reservations.charge("control", active.channel.body)!

      if (lateHandout) {
        env.host.exposeAreas()
        expect(countHoldersByState(env.ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(
          0,
        )
        expect(
          countHoldersByState(env.ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES),
        ).toBe(0)
      }

      // Retire with positive owner + guest proofs while GC is withheld: zero idle entries, both stay held!
      await retireGuestImage(env.host, active.key, true)
      expect(countHoldersByState(env.ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(0)
      expect(
        countHoldersByState(env.ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES),
      ).toBe(0)
      expect(laneCharge.charged).toBe(true)
      expect(bodyCharge.charged).toBe(true)

      // Disposal moves both 131,096 B buffers to AwaitingCollection without releasing until finalization.
      env.host.dispose()
      env.reservations.dispose()
      expect(laneCharge.charged).toBe(true)
      expect(bodyCharge.charged).toBe(true)
      expect(
        countHoldersByState(
          env.ledger,
          "control",
          ChargeState.AwaitingCollection,
          OWNER_LANE_BYTES,
        ),
      ).toBe(1)
      expect(
        countHoldersByState(
          env.ledger,
          "control",
          ChargeState.AwaitingCollection,
          OWNER_BODY_MAX_BYTES,
        ),
      ).toBe(1)
      expect(env.ledger.snapshot().awaitingReleaseBytes).toBe(
        GUEST_AREA_BYTES + env.host.fault.byteLength + env.host.doorbell.byteLength,
      )

      // Finalization receipts clear both exposed buffers cleanly.
      env.finalizer.fireAll()
      expect(laneCharge.charged).toBe(false)
      expect(bodyCharge.charged).toBe(false)
      expect(env.ledger.snapshot().reservedBytes).toBe(0)
      expect(env.ledger.snapshot().awaitingReleaseBytes).toBe(0)
    }

    await verifyExposedLifetime(false)
    await verifyExposedLifetime(true)
  })

  test("late exposeAreas() keeps a still-idle pooled guest pair charged until finalization", async () => {
    const env = setupChargedOwner()
    const idleGuest = env.host.registerImage(
      env.rootKey,
      env.rootTransport,
      env.rootFs,
      ImageHolder.GUEST,
    )
    const laneCharge = env.reservations.charge("control", idleGuest.channel.lane)!
    const bodyCharge = env.reservations.charge("control", idleGuest.channel.body)!

    // Retire with positive owner + guest proofs and leave the pair idle in the pool (no checkout).
    await retireGuestImage(env.host, idleGuest.key, true)
    expect(laneCharge.pooled).toBe(true)
    expect(bodyCharge.pooled).toBe(true)
    expect(countHoldersByState(env.ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(1)
    expect(countHoldersByState(env.ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(
      1,
    )

    // Late exposure drains the idle pool without releasing either charge.
    env.host.exposeAreas()
    expect(countHoldersByState(env.ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(0)
    expect(countHoldersByState(env.ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(
      0,
    )
    expect(laneCharge.pooled).toBe(false)
    expect(bodyCharge.pooled).toBe(false)
    expect(laneCharge.charged).toBe(true)
    expect(bodyCharge.charged).toBe(true)

    // Disposal moves the full 131,096 B idle-at-exposure pair to AwaitingCollection until GC.
    env.host.dispose()
    env.reservations.dispose()
    expect(laneCharge.charged).toBe(true)
    expect(bodyCharge.charged).toBe(true)
    expect(
      countHoldersByState(env.ledger, "control", ChargeState.AwaitingCollection, OWNER_LANE_BYTES),
    ).toBe(1)
    expect(
      countHoldersByState(
        env.ledger,
        "control",
        ChargeState.AwaitingCollection,
        OWNER_BODY_MAX_BYTES,
      ),
    ).toBe(1)
    expect(env.ledger.snapshot().awaitingReleaseBytes).toBe(
      GUEST_AREA_BYTES + env.host.fault.byteLength + env.host.doorbell.byteLength,
    )

    // Finalization receipts clear both exposed buffers cleanly.
    env.finalizer.fireAll()
    expect(laneCharge.charged).toBe(false)
    expect(bodyCharge.charged).toBe(false)
    expect(env.ledger.snapshot().reservedBytes).toBe(0)
    expect(env.ledger.snapshot().awaitingReleaseBytes).toBe(0)
  })

  test("unproven guest stop records permanent 131,096 B debt while still-pending proof stays held without premature debt", async () => {
    const { finalizer, ledger, reservations, host, rootTransport, rootFs, rootKey } =
      setupChargedOwner()

    const unproven = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST)
    const pending = host.registerImage(rootKey, rootTransport, rootFs, ImageHolder.GUEST)
    const unprovenLane = reservations.charge("control", unproven.channel.lane)!
    const unprovenBody = reservations.charge("control", unproven.channel.body)!
    const pendingLane = reservations.charge("control", pending.channel.lane)!
    const pendingBody = reservations.charge("control", pending.channel.body)!

    // 1. Terminal unproven guest stop + owner retirement -> permanent 131,096 B Debt.
    await retireGuestImage(host, unproven.key, false)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_LANE_BYTES)).toBe(0)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(0)
    expect(unprovenLane.charged).toBe(true)
    expect(unprovenBody.charged).toBe(true)
    expect(ledger.snapshot().debtBytes).toBe(GUEST_AREA_BYTES)

    // 2. Owner retirement alone (guest stop still pending) keeps area Live + held with 0 extra debt.
    const pendingAck = host.retireImage(pending.key)
    if (pendingAck) await pendingAck
    await flushMicrotasks()
    expect(pendingLane.charged).toBe(true)
    expect(pendingBody.charged).toBe(true)
    expect(countHoldersByState(ledger, "control", ChargeState.Live, OWNER_LANE_BYTES)).toBe(1)
    expect(countHoldersByState(ledger, "control", ChargeState.Live, OWNER_BODY_MAX_BYTES)).toBe(1)
    expect(ledger.snapshot().debtBytes).toBe(GUEST_AREA_BYTES)

    // 3. Disposal + finalization receipts: unproven 131,096 B stays permanently in debtBytes;
    // still-pending proof stays deferred/held (neither released nor prematurely turned to Debt).
    host.dispose()
    reservations.dispose()
    finalizer.fireAll()
    expect(unprovenLane.charged).toBe(true)
    expect(unprovenBody.charged).toBe(true)
    expect(pendingLane.charged).toBe(true)
    expect(pendingBody.charged).toBe(true)
    expect(ledger.snapshot().debtBytes).toBe(GUEST_AREA_BYTES)

    // 4. Late positive proof for pending releases it cleanly; unproven debt survives forever.
    host.imageStopped(pending.key, true)
    await flushMicrotasks()
    expect(pendingLane.charged).toBe(false)
    expect(pendingBody.charged).toBe(false)
    expect(unprovenLane.charged).toBe(true)
    expect(unprovenBody.charged).toBe(true)
    expect(ledger.snapshot().debtBytes).toBe(GUEST_AREA_BYTES)
    expect(ledger.snapshot().reservedBytes).toBe(GUEST_AREA_BYTES)
  })
})

describe("SAB Slice S3: Pool 3 — Terminal output rings (cap 8, zeroing, re-arm, gates, expiry)", () => {
  test("zeroes all bytes, re-arms H.armed = 1 on checkout, caps at 8, and gates on retire + exit + !exposed", () => {
    const timer = createInspectableClock()
    const { ledger, reservations } = openBoundedLedger(8 * 1024 * 1024)
    const outputs = new TerminalOutputs(
      {
        table: new ProcessTable(),
        reservations,
        processesPrivate: () => true,
        ringPoolClock: timer.clock,
      },
      () => false,
      (error) => {
        throw error
      },
    )
    cleanups.push(() => outputs.clear())

    // 1. Open tracked ring, write data + sentinel bytes, clear H.armed via writer.
    const first = outputs.openTracked(1)
    const firstSab = first.reader.connection.buffer
    const writer = attachTerminalOutput(first.reader.connection, {
      checkActive: () => {},
      interrupted: () => false,
      doorbell: () => {},
    })
    writer.writable() // clears H.armed to 0
    expect(
      Atomics.load(new Int32Array(firstSab, 0, TERMINAL_HEADER_WORDS), TERMINAL_HEADER_ARMED_WORD),
    ).toBe(0)
    new Uint8Array(
      firstSab,
      TERMINAL_HEADER_BYTES,
      firstSab.byteLength - TERMINAL_HEADER_BYTES,
    ).fill(SENTINEL_BYTE)

    // Gate A: worker exit alone (reader not retired) MUST NOT pool or zero!
    first.settle(true)
    expect(
      countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(0)
    expect(new Uint8Array(firstSab, TERMINAL_HEADER_BYTES, 1)[0]).toBe(SENTINEL_BYTE)

    // Gate B: reader.retire() completes both gates -> zeroes all 65,568 B and enters Idle pool!
    first.reader.retire()
    expect(
      countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(1)
    assertAllZero(firstSab)

    // Checkout reuses exact SAB, cancels timer, zeroes all payload, and re-arms H.armed = 1!
    const scheduled = timer.all.slice()
    const second = outputs.openTracked(2)
    expect(second.reader.connection.buffer).toBe(firstSab)
    expect(timer.activeCount()).toBe(0)
    const header = new Int32Array(firstSab, 0, TERMINAL_HEADER_WORDS)
    expect(Atomics.load(header, TERMINAL_HEADER_ARMED_WORD)).toBe(1)
    for (let word = 0; word < TERMINAL_HEADER_WORDS; word++) {
      if (word !== TERMINAL_HEADER_ARMED_WORD) expect(Atomics.load(header, word)).toBe(0)
    }
    assertAllZero(firstSab, TERMINAL_HEADER_BYTES)

    // Stale 30 s timer callback after checkout MUST NOT touch live ring!
    for (const entry of scheduled) entry.fire()
    expect(reservations.ownsBuffer("control", firstSab)).toBe(true)

    // Gate C: reader.retire() alone (worker exit withheld) MUST NOT pool!
    second.reader.retire()
    expect(
      countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(0)
    second.settle(true)
    expect(
      countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(1)

    // 30 s expiry releases idle ring cleanly.
    timer.advance(SLAB_POOL_IDLE_MS)
    expect(
      countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(0)

    // Cap 8: open, retire, and settle 10 rings -> 8 stay Idle, 2 excess release!
    const batch = Array.from({ length: 10 }, () => outputs.openTracked(3))
    for (const item of batch) {
      item.reader.retire()
      item.settle(true)
    }
    expect(
      countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(8)

    // Unproven stop never pools (becomes permanent Debt).
    const unproven = outputs.openTracked(4)
    unproven.reader.retire()
    unproven.settle(false)
    expect(
      countHoldersByState(ledger, "control", ChargeState.Debt, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(1)

    // exposeAll() drains and exposes the 7 remaining pooled idle rings without releasing them ahead of finalization.
    outputs.exposeAll()
    expect(
      countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(0)
    expect(
      countHoldersByState(ledger, "control", ChargeState.Live, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(7)
    const exposed = outputs.openTracked(5)
    exposed.reader.retire()
    exposed.settle(true)
    expect(
      countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(0)

    // Late exit proof after dispose() never repopulates a fresh TerminalOutputs pool.
    const isolated = openBoundedLedger(4 * 1024 * 1024)
    const outputs2 = new TerminalOutputs(
      {
        table: new ProcessTable(),
        reservations: isolated.reservations,
        processesPrivate: () => true,
        ringPoolClock: timer.clock,
      },
      () => false,
      (error) => {
        throw error
      },
    )
    const late = outputs2.openTracked(6)
    late.reader.retire()
    outputs2.dispose()
    late.settle(true)
    expect(
      countHoldersByState(
        isolated.ledger,
        "control",
        ChargeState.Idle,
        TERMINAL_OUTPUT_BUFFER_BYTES,
      ),
    ).toBe(0)
    expect(
      countHoldersByState(
        isolated.ledger,
        "control",
        ChargeState.Live,
        TERMINAL_OUTPUT_BUFFER_BYTES,
      ),
    ).toBe(0)
    outputs2.clear()
    expect(
      countHoldersByState(isolated.ledger, "control", ChargeState.Live, TERMINAL_ORDER_BYTES),
    ).toBe(0)
  })
})

function watString(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
}

const LEAF_WASM = await compileWat(
  "s3-churn-leaf.wat",
  `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 1)
    (func (export "_start") (call $exit (i32.const 0))))`,
)

const EMIT_WASM = await compileWat(
  "s3-churn-emit.wat",
  `(module
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 32) "s3-ok")
    (func (export "_start")
      (i32.store (i32.const 0) (i32.const 32))
      (i32.store (i32.const 4) (i32.const 5))
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
      (call $exit (i32.const 0))))`,
)

const PASS_WASM = await compileWat(
  "s3-churn-pass.wat",
  `(module
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 1)
    (func (export "_start")
      (local $got i32)
      (loop $pump
        (i32.store (i32.const 0) (i32.const 48))
        (i32.store (i32.const 4) (i32.const 48))
        (if (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8))
          (then (call $exit (i32.const 2))))
        (local.set $got (i32.load (i32.const 8)))
        (if (i32.eqz (local.get $got)) (then (call $exit (i32.const 0))))
        (i32.store (i32.const 16) (i32.const 48))
        (i32.store (i32.const 20) (local.get $got))
        (if (call $write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24))
          (then (call $exit (i32.const 3))))
        (br $pump))))`,
)

const CHURN_LEAF_SPEC = JSON.stringify({
  executable: "/bin/leaf",
  argv: ["/bin/leaf"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [],
})
const CHURN_P1 = JSON.stringify({
  executable: "/bin/emit",
  argv: ["/bin/emit"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [{ child: 1, parent: 5 }],
})
const CHURN_P2 = JSON.stringify({
  executable: "/bin/pass",
  argv: ["/bin/pass"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [
    { child: 0, parent: 4 },
    { child: 1, parent: 7 },
  ],
})
const CHURN_P3 = JSON.stringify({
  executable: "/bin/pass",
  argv: ["/bin/pass"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [
    { child: 0, parent: 6 },
    { child: 1, parent: 1 },
  ],
})

const SINGLE_ROOT_FORKS = 40
const SINGLE_ROOT_PIPELINES = 20

const SINGLE_ROOT_CHURN_WASM = await compileWat(
  "s3-single-root-churn.wat",
  `(module
    (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
    (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 256) "${watString(CHURN_LEAF_SPEC)}")
    (data (i32.const 512) "${watString(CHURN_P1)}")
    (data (i32.const 768) "${watString(CHURN_P2)}")
    (data (i32.const 1024) "${watString(CHURN_P3)}")
    (func $reap (param $pid i32)
      (if (i32.le_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 30))))
      (if (i32.lt_s
            (call $waitid
              (i32.const ${WaitIdType.P_PID})
              (local.get $pid)
              (i32.const ${WaitIdOptions.WEXITED})
              (i32.const 96))
            (i32.const 0))
        (then (call $exit (i32.const 31)))))
    (func (export "_start")
      (local $i i32)
      (local $a i32)
      (local $b i32)
      (local $c i32)
      ;; 40 sequential child spawns under one root.
      (local.set $i (i32.const 0))
      (loop $forks
        (call $reap (call $spawn (i32.const 256) (i32.const ${CHURN_LEAF_SPEC.length})))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $forks (i32.lt_u (local.get $i) (i32.const ${SINGLE_ROOT_FORKS}))))
      ;; 20 sequential 3-stage pipelines under the same root (1 root + 3 closing + 3 starting = 7 x 64 MiB < 512 MiB).
      (local.set $i (i32.const 0))
      (loop $pipes
        (if (call $pipe (i32.const 16)) (then (call $exit (i32.const 40))))
        (if (call $pipe (i32.const 24)) (then (call $exit (i32.const 41))))
        (local.set $a (call $spawn (i32.const 512) (i32.const ${CHURN_P1.length})))
        (local.set $b (call $spawn (i32.const 768) (i32.const ${CHURN_P2.length})))
        (local.set $c (call $spawn (i32.const 1024) (i32.const ${CHURN_P3.length})))
        (drop (call $close (i32.const 4)))
        (drop (call $close (i32.const 5)))
        (drop (call $close (i32.const 6)))
        (drop (call $close (i32.const 7)))
        (call $reap (local.get $a))
        (call $reap (local.get $b))
        (call $reap (local.get $c))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $pipes (i32.lt_u (local.get $i) (i32.const ${SINGLE_ROOT_PIPELINES}))))
      (call $exit (i32.const 0))))`,
)

function hasLiveGuestControl(ledger: SharedMemoryLedger): boolean {
  return ledger
    .snapshot()
    .holders.some((holder) => holder.label === "guest-control" && holder.state === ChargeState.Live)
}

async function runBounded512MiBChurn(): Promise<void> {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(512 * 1024 * 1024),
    counts: BOUNDED_COUNTS,
  })
  await withIsolatedLedger(platform, async ({ ledger }) => {
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      sharedMemory: platform,
    })
    try {
      await runtime.filesystem.mkdirp("/bin")
      await runtime.filesystem.writeFile("/bin/leaf", LEAF_WASM, { mode: 0o755 })
      await runtime.filesystem.writeFile("/bin/emit", EMIT_WASM, { mode: 0o755 })
      await runtime.filesystem.writeFile("/bin/pass", PASS_WASM, { mode: 0o755 })
      await runtime.filesystem.writeFile("/bin/churn", SINGLE_ROOT_CHURN_WASM, { mode: 0o755 })

      const chunks: Uint8Array[] = []
      const handle = runtime.spawn("/bin/churn", [], {
        stdout: { onChunk: (chunk) => void chunks.push(chunk.slice()) },
      })
      const result = await handle.result
      expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
      expect(DECODER.decode(Buffer.concat(chunks))).toBe("s3-ok".repeat(SINGLE_ROOT_PIPELINES))

      // Wait for exited Workers' asynchronous `close` events to settle their grants and slabs.
      await waitFor(() => !hasLiveGuestControl(ledger), "guest control grant settlement", 10_000)

      const snap = ledger.snapshot()
      // Zero pipe/exec debt; at most 0 or 1 root shareDirectoryOfd (32 B) residual quota.
      expect(snap.debtBytes).toBeLessThanOrEqual(DIRECTORY_OFD_BYTES)
      // Slab pooling keeps BOTH reservedBytes (< 10 MiB) AND uncollectedBytes (< 5 MiB) flat
      // across 101 spawned images (40 forks + 20 x 3 pipeline stages + root) with GC withheld!
      expect(snap.reservedBytes).toBeLessThan(10 * 1024 * 1024)
      expect(snap.uncollectedBytes).toBeLessThan(5 * 1024 * 1024)
      // Verify pooled idle slabs stayed within each pool's cap of 8!
      expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Idle)).toBeLessThanOrEqual(
        SPARE_LANES,
      )
      expect(
        countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Idle),
      ).toBeLessThanOrEqual(SPARE_LANES)
      expect(
        countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES),
      ).toBeLessThanOrEqual(8)
      expect(
        countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
      ).toBeLessThanOrEqual(8)
      // Verify reuse actually occurred (at least 1 idle slab in each pool after 101 images).
      expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Idle)).toBeGreaterThan(0)
      expect(
        countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Idle),
      ).toBeGreaterThan(0)
      expect(
        countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES),
      ).toBeGreaterThan(0)
      expect(
        countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
      ).toBeGreaterThan(0)
    } finally {
      await runtime.dispose()
    }

    // Clean dispose flushes every idle pool slab!
    expect(countHoldersByState(ledger, "filesystem-root", ChargeState.Idle)).toBe(0)
    expect(countHoldersByState(ledger, "filesystem-slot-table", ChargeState.Idle)).toBe(0)
    expect(countHoldersByState(ledger, "control", ChargeState.Idle, OWNER_BODY_MAX_BYTES)).toBe(0)
    expect(
      countHoldersByState(ledger, "control", ChargeState.Idle, TERMINAL_OUTPUT_BUFFER_BYTES),
    ).toBe(0)
  })
}

describe("SAB Slice S3: bounded 512 MiB churn (40 forks + 20 single-root pipelines)", () => {
  test(
    "keeps reservedBytes and uncollectedBytes bounded, zero ENOMEM, zero pipe/exec debt, and disposes cleanly",
    runBounded512MiBChurn,
    CHURN_TEST_TIMEOUT_MS,
  )
})
