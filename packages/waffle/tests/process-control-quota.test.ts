import { afterEach, expect, test } from "bun:test"
import { ProcessError } from "../core/control/errors.js"
import {
  CONTROL_GRANT_BYTES,
  CONTROL_GRANT_STATE_BYTES,
  createSharedControlAllocator,
} from "../memory/control.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  pages,
  PAGE_BYTES,
  SharedMemoryLedger,
  type ProcessPlan,
  type RuntimeReservations,
  type SharedGuestAlias,
  type SharedGuestBacking,
  type SharedGuestStop,
  type SharedMemoryPlatform,
} from "../memory/reservations.js"

// Linux charges resource limits per thread group. A bounded page charges one control quota per
// process image generation, and every thread image of that generation draws on it.

const THREADS = 32
const MAIN_TID = 0
const GUEST_CONTROL = "guest-control"
const owner = { directory: "quota-test-directory", pid: 7, generation: 1 }
const shape = {
  initialPages: pages(1),
  actualMaximumPages: pages(16),
  sourceMaximumPages: pages(16),
}
const heapBytes = shape.actualMaximumPages * PAGE_BYTES
const quotaBytes = CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES
const counts = { fixedBuffer: true, sharedMemory: true, privateMemory: true }
const bounded = (budget: number) =>
  declareSharedMemoryPlatform({ kind: "bounded", budgetBytes: bytes(budget), counts })
const unbounded = declareSharedMemoryPlatform({ kind: "unbounded" })
const stopped: SharedGuestStop = { idle() {}, terminate() {}, cleanup() {} }

const runtimes = new Set<RuntimeReservations>()
afterEach(() => {
  for (const runtime of runtimes) runtime.dispose()
  runtimes.clear()
})

function open(platform: SharedMemoryPlatform) {
  const runtime = new SharedMemoryLedger(platform).openRuntime(platform)
  runtimes.add(runtime)
  const backing = runtime.sharedGuests.create({ owner, ...shape })
  return { runtime, backing }
}

function plan(alias: SharedGuestAlias): ProcessPlan {
  return {
    pid: owner.pid,
    executable: "process-control-quota",
    guest: { kind: "shared-alias", alias, owner },
    group: "none",
    controls: true,
    connection: true,
  }
}

function launch(runtime: RuntimeReservations, backing: SharedGuestBacking, tid: number) {
  const alias = backing.alias(tid)
  const ticket = runtime.admit(plan(alias))
  const running = ticket.launched()
  alias.transfer()
  const allocate = createSharedControlAllocator(ticket.control, running.controlAllocated)
  return { alias, ticket, allocate }
}

function launchProcess(runtime: RuntimeReservations, backing: SharedGuestBacking) {
  const main = launch(runtime, backing, MAIN_TID)
  const threads = Array.from({ length: THREADS }, (_, index) => launch(runtime, backing, index + 1))
  return { main, threads }
}

const quotaHolders = (runtime: RuntimeReservations) =>
  runtime
    .snapshot()
    .holders.filter(
      (holder) => holder.label === GUEST_CONTROL && holder.declaredBytes === CONTROL_GRANT_BYTES,
    )

test("a bounded 32-thread process charges one control quota, not one per thread", () => {
  const { runtime, backing } = open(bounded(heapBytes + 2 * quotaBytes))
  const main = launch(runtime, backing, MAIN_TID)
  const withMain = runtime.snapshot().reservedBytes
  expect(withMain).toBe(heapBytes + quotaBytes)
  const threads = Array.from({ length: THREADS }, (_, index) => launch(runtime, backing, index + 1))
  expect(runtime.snapshot().reservedBytes).toBe(withMain)
  expect(quotaHolders(runtime)).toHaveLength(1)
  for (const thread of threads) expect(thread.ticket.control).toBe(main.ticket.control)
})

test("every image of the process draws on the one quota", () => {
  const { runtime, backing } = open(bounded(heapBytes + quotaBytes))
  const { main, threads } = launchProcess(runtime, backing)
  const last = threads.at(-1)!
  main.allocate(CONTROL_GRANT_BYTES - 64)
  threads[0]!.allocate(32)
  last.allocate(32)
  expect(() => last.allocate(1)).toThrow(ProcessError)
  expect(() => main.allocate(1)).toThrow("grant exhausted")
})

test("a joining thread's admission check needs no quota headroom", () => {
  const { runtime, backing } = open(bounded(heapBytes + quotaBytes))
  launch(runtime, backing, MAIN_TID)
  expect(runtime.snapshot().availableBytes).toBe(0)
  const thread = backing.alias(1)
  expect(runtime.check(plan(thread))).toEqual({ kind: "admitted" })
  expect(() => runtime.admit(plan(thread))).not.toThrow()
})

test("the images fence settles the quota, and exit leaves only consumed debt", async () => {
  const { runtime, backing } = open(bounded(heapBytes + quotaBytes))
  const baseline = runtime.snapshot().reservedBytes
  const { main, threads } = launchProcess(runtime, backing)
  const charged = runtime.snapshot().reservedBytes
  threads[0]!.allocate(96)
  for (const thread of threads.slice(0, THREADS / 2)) await thread.alias.stop(stopped)
  expect(runtime.snapshot().reservedBytes).toBe(charged)
  backing.seal()
  await main.alias.stop(stopped)
  for (const thread of threads.slice(THREADS / 2)) await thread.alias.stop(stopped)
  // Every image stopped, but only the fence proves it.
  expect(quotaHolders(runtime)).toHaveLength(1)
  expect(runtime.snapshot().reservedBytes).toBe(charged)
  await backing.fence({ kind: "images", revoked: Promise.resolve() })
  expect(quotaHolders(runtime)).toHaveLength(0)
  expect(backing.retire().kind).toBe("awaiting-collection")
  expect(runtime.snapshot()).toMatchObject({
    reservedBytes: baseline + 96,
    debtBytes: 96,
    awaitingReleaseBytes: heapBytes,
  })
})

test("an unproven thread stop keeps the one quota as debt", async () => {
  const { runtime, backing } = open(bounded(heapBytes + quotaBytes))
  const { main, threads } = launchProcess(runtime, backing)
  const failing = threads[0]!
  const stop = failing.alias.stop({
    ...stopped,
    terminate() {
      throw new Error("native termination failed")
    },
  })
  expect(await stop.catch((error: unknown) => error)).toBeInstanceOf(AggregateError)
  backing.seal()
  await main.alias.stop(stopped)
  for (const thread of threads.slice(1)) await thread.alias.stop(stopped)
  expect(runtime.snapshot().debtBytes).toBe(heapBytes + CONTROL_GRANT_BYTES)
})

test("a thread launch aborted mid-admission leaves the process quota charged", () => {
  const { runtime, backing } = open(bounded(heapBytes + quotaBytes))
  const main = launch(runtime, backing, MAIN_TID)
  const charged = runtime.snapshot().reservedBytes
  const alias = backing.alias(1)
  const ticket = runtime.admit(plan(alias))
  ticket.abort()
  alias.abortBeforeTransfer()
  expect(quotaHolders(runtime)).toHaveLength(1)
  expect(runtime.snapshot().reservedBytes).toBe(charged)
  expect(() => main.allocate(64)).not.toThrow()
  expect(() => launch(runtime, backing, 2)).not.toThrow()
})

test("a main launch rolled back before any Worker returns the quota at its no-agent fence", async () => {
  const { runtime, backing } = open(bounded(heapBytes + quotaBytes))
  const alias = backing.alias(MAIN_TID)
  const ticket = runtime.admit(plan(alias))
  ticket.abort()
  expect(quotaHolders(runtime)).toHaveLength(1)
  alias.abortBeforeTransfer()
  await backing.fence({ kind: "no-agent" })
  expect(quotaHolders(runtime)).toHaveLength(0)
  expect(backing.retire().kind).toBe("awaiting-collection")
  expect(runtime.snapshot()).toMatchObject({ reservedBytes: heapBytes, debtBytes: 0 })
})

test("the default policy keeps unbounded per-image controls with no quota", () => {
  const { runtime, backing } = open(unbounded)
  const baseline = runtime.snapshot().reservedBytes
  const { main, threads } = launchProcess(runtime, backing)
  expect(main.ticket.control).toEqual({ kind: "unbounded" })
  for (const thread of threads) expect(thread.ticket.control).toEqual({ kind: "unbounded" })
  expect(quotaHolders(runtime)).toHaveLength(0)
  expect(runtime.snapshot().reservedBytes).toBe(baseline)
  main.allocate(48)
  threads[0]!.allocate(16)
  expect(runtime.snapshot().reservedBytes).toBe(baseline + 64)
})
