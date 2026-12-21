import { afterEach, expect, test } from "bun:test"
import type { WorkerLaunchOptions } from "../browser/process-broker/contracts.js"
import { MainLaunchPlan } from "../browser/process-broker/sleep/plan.js"
import { ThreadParkManager } from "../browser/process-broker/threads/park.js"
import { SharedMemoryHost } from "../browser/process-broker/threads/shared-memory.js"
import { WorkerAdmissions } from "../browser/process-broker/worker-plan.js"
import { RuntimeService, serviceWorkerSource } from "../browser/worker/source.js"
import { SLEEP_CONTROL_BYTES, SleepControl } from "../core/control/sleep.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
} from "../memory/reservations.js"
import type { ProcessContext } from "../proc/types.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { launchRoom, preview1Launch } from "../programs/preview1.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { participant } from "./sleep-broker-fixture.js"

useGlobalWorkerRestore(afterEach)

const BUDGET = bytes(512 * 1024 ** 2)
const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: BUDGET,
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})
const ordinary = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))

function fixture() {
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const host = new SharedMemoryHost(
    reservations,
    (error) => {
      throw error
    },
    { set: setTimeout, clear: clearTimeout },
  )
  const parks = new ThreadParkManager(reservations, () => true)
  const admissions = new WorkerAdmissions(host, parks, () => reservations.sizing.groupShape())
  const page = { private: true }
  const plan = new MainLaunchPlan(
    { processesPrivate: () => page.private } as never,
    admissions,
    new Map(),
    { needsLane: () => false } as never,
    { planCompanion: () => undefined } as never,
  )
  const transport = createWorkerProcessTransport({ capacity: 2 })
  const revokers = new Set<() => void>()

  function launch(module = participant, extra: Partial<WorkerLaunchOptions> = {}) {
    const context = {
      module,
      interruptible: true,
      request: { executable: "/bin/shell" },
      registerRevocation(hook: () => void) {
        revokers.add(hook)
        return () => revokers.delete(hook)
      },
    } as unknown as ProcessContext
    plan.beforeLaunch(transport, context, {
      worker: serviceWorkerSource(RuntimeService.Preview1, undefined),
      [preview1Launch]: true,
      request: { module, interruptible: true, args: [], env: {} },
      ...extra,
    })
  }

  /** The room of a launch that had to go through the gate. */
  function room() {
    try {
      launch()
    } catch (error) {
      return launchRoom.get(error as object)!
    }
    throw new Error("Expected the launch to need a reservation")
  }

  const fill = () => reservations.reserveBuffers([{ kind: "fixed-buffer", length: BUDGET }])
  const reserved = () => reservations.snapshot().reservedBytes
  return { admissions, transport, page, launch, room, revokers, fill, reserved }
}

test("a sleep-capable launch without memory reserves it first, then goes straight on", async () => {
  const { admissions, transport, launch, room, revokers, reserved } = fixture()
  await room()
  expect(revokers.size).toBe(0)
  expect(admissions.holds(transport)).toBe(true)
  const held = reserved()
  expect(held).toBeGreaterThan(0)
  launch()
  expect(reserved()).toBe(held)
  admissions.releaseBeforeAttach(transport)
  expect(reserved()).toBe(0)
  expect(admissions.active).toBe(false)
  admissions.dispose()
})

test("a launch that cannot sleep never reaches the gate", () => {
  const { page, launch, reserved, admissions } = fixture()
  launch(ordinary)
  launch(participant, { worker: "embedder.js" })
  launch(participant, { graphics: {} as never })
  launch(participant, { network: {} as never })
  launch(participant, { [preview1Launch]: undefined })
  page.private = false
  launch()
  expect(reserved()).toBe(0)
  expect(admissions.active).toBe(false)
})

test("a launch that nothing can make room for is refused, and a later one still gets its memory", async () => {
  const { admissions, transport, room, fill } = fixture()
  const full = fill()
  await expect(room()).rejects.toBeInstanceOf(SharedMemoryAdmissionError)
  expect(admissions.holds(transport)).toBe(false)
  full.release()
  await room()
  expect(admissions.holds(transport)).toBe(true)
  admissions.dispose()
})

test("a process that dies while its launch waits for memory stops waiting", async () => {
  const { admissions, transport, room, revokers, fill, reserved } = fixture()
  const booting = new SleepControl(new SharedArrayBuffer(SLEEP_CONTROL_BYTES))
  admissions.gate.track(booting, () => {})
  const full = fill()
  const waiting = room()
  expect(revokers.size).toBe(1)
  for (const revoke of revokers) revoke()
  await expect(waiting).rejects.toThrow("process exited")
  expect(revokers.size).toBe(0)
  full.release()
  expect(admissions.holds(transport)).toBe(false)
  expect(reserved()).toBe(0)
  admissions.dispose()
})
