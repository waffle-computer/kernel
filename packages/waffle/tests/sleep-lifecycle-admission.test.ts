import { expect, test } from "bun:test"
import { MainImageAdmissionGate } from "../browser/process-broker/sleep/admission.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  GroupPlan,
  SharedMemoryLedger,
  type ProcessPlan,
} from "../memory/reservations.js"
import { SleepControl, SLEEP_CONTROL_BYTES } from "../core/control/sleep.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { manualClock } from "./fixtures/manual-clock.js"

const BUDGET = bytes(512 * 1024 ** 2)
const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: BUDGET,
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})
const plan: ProcessPlan = {
  pid: 2,
  executable: "shell",
  guest: { kind: "declared", memories: [] },
  group: GroupPlan.NONE,
  connection: true,
  controls: true,
}
const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))

test("two wakes that keep failing back off on their own timers and never retry each other", async () => {
  const { clock, advance } = manualClock()
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const gate = new MainImageAdmissionGate(reservations, { clock })
  const { signal } = new AbortController()
  const attempts: string[] = []

  /** Claims a whole wake, fails before its Worker posts, then returns every charge. */
  async function fail(name: string) {
    attempts.push(name)
    const transport = createWorkerProcessTransport({ capacity: 2 })
    const request = { attachShapes: [], sleepControl: true, wake: true, module, signal }
    const hold = await gate.admitBeforeAttach(transport, plan, request)
    hold.attach(() => {})
    gate.forLaunch(transport)!.launch(module, ({ attachHeadroom, ticket }) => {
      attachHeadroom.release()
      ticket!.abort()
    })
  }

  async function retry(name: string, failures: number) {
    for (let failure = 0; failure < failures; failure++) {
      const epoch = gate.externalCapacityEpoch
      await fail(name)
      await gate.waitForRetry(epoch, failure, signal)
    }
  }

  async function elapse(ms: number) {
    advance(ms)
    // Let a resumed waiter fail again and register its next delay before time moves on.
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  }

  const epoch = gate.externalCapacityEpoch
  const first = retry("first", 3)
  await elapse(0)
  await elapse(20)
  const second = retry("second", 2)
  await elapse(0)
  expect(attempts).toEqual(["first", "second"])
  await elapse(29)
  expect(attempts).toHaveLength(2)
  await elapse(1)
  expect(attempts).toEqual(["first", "second", "first"])
  await elapse(19)
  expect(attempts).toHaveLength(3)
  await elapse(1)
  expect(attempts).toEqual(["first", "second", "first", "second"])
  await elapse(79)
  expect(attempts).toHaveLength(4)
  await elapse(1)
  expect(attempts).toEqual(["first", "second", "first", "second", "first"])
  expect(gate.externalCapacityEpoch).toBe(epoch)
  expect(reservations.snapshot().reservedBytes).toBe(0)
  await elapse(200)
  await Promise.all([first, second])
  gate.dispose()
})

test("a full ledger admits the waiting launch when a booting shell first prompts and is put to sleep", async () => {
  const { clock, pending } = manualClock()
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const gate = new MainImageAdmissionGate(reservations, { clock })
  const occupied = reservations.reserveBuffers([{ kind: "fixed-buffer", length: BUDGET }])
  const booting = new SleepControl(new SharedArrayBuffer(SLEEP_CONTROL_BYTES))
  const evicted = Promise.withResolvers<void>()
  gate.track(booting, evicted.resolve)
  const transport = createWorkerProcessTransport({ capacity: 2 })
  const admission = gate.admitBeforeAttach(transport, plan, {
    attachShapes: [],
    sleepControl: true,
  })
  await Promise.resolve()
  expect(booting.requested()).toBe(0)
  booting.advertise(1n)
  gate.eligible(booting)
  await Promise.resolve()
  await Promise.resolve()
  expect(booting.requested()).toBeGreaterThan(0)
  await evicted.promise
  occupied.release()
  gate.untrack(booting)
  ;(await admission).release()
  expect(pending()).toBe(0)
  gate.dispose()
})
