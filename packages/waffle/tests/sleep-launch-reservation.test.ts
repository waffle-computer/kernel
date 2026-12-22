import { afterEach, expect, test } from "bun:test"
import { participates } from "../browser/process-broker/threads/sleep-control.js"
import { SLEEP_CONTROL_BYTES, SleepControl } from "../core/control/sleep.js"
import { SharedMemoryAdmissionError } from "../memory/reservations.js"
import { preview1Launch } from "../programs/preview1.js"
import { preparedContinuations } from "../core/wasi/preview1-abi-summary.js"
import { declareSharedMemoryModule, inspectSharedMemorySource } from "../memory/declarations.js"
import { PREPARE_SLEEP_EXPORT, WasmSleepImport } from "../memory/wasm-format.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { participant } from "./sleep-broker-fixture.js"
import { launchFixture } from "./sleep-launch-fixture.js"

useGlobalWorkerRestore(afterEach)

const ordinary = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))

test("a sleep-capable launch without memory reserves it first, then goes straight on", async () => {
  const { admissions, sleep, transport, launch, room, revokers, reserved } = launchFixture()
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
  await sleep.dispose()
})

test("a launch that cannot sleep never reaches the gate or loads its code", () => {
  const { page, plan, launch, reserved, admissions } = launchFixture()
  launch(ordinary)
  launch(participant, { worker: "embedder.js" })
  launch(participant, { graphics: {} as never })
  launch(participant, { network: {} as never })
  launch(participant, { [preview1Launch]: undefined })
  expect(plan.loading(ordinary)).toBeUndefined()
  page.private = false
  launch()
  expect(plan.loading(participant)).toBeUndefined()
  expect(reserved()).toBe(0)
  expect(admissions.active).toBe(false)
  expect(page.loads).toBe(0)
})

test("a launch whose program declares shared memory takes no private reservation", async () => {
  const source = await compileWat(
    "shared-sleep.wat",
    `(module
      (import "env" "memory" (memory 1 2 shared))
      (import "runtime_proc" "${WasmSleepImport.READ}" (func (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESERVE}" (func (param i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESUME}" (func (result i32)))
      (func (export "_start"))
      (func (export "${PREPARE_SLEEP_EXPORT}") (param i32 i32 i32) (result i32) i32.const 0))`,
  )
  const shared = new WebAssembly.Module(source)
  preparedContinuations.add(shared)
  const { page, launch, reserved, admissions } = launchFixture()
  expect(participates(shared)).toBe(true)
  declareSharedMemoryModule(shared, inspectSharedMemorySource(source)!)
  launch(shared)
  expect(reserved()).toBe(0)
  expect(admissions.active).toBe(false)
  expect(page.loads).toBe(0)
})

test("a launch that nothing can make room for is refused, and a later one still gets its memory", async () => {
  const { admissions, sleep, transport, room, fill } = launchFixture()
  const full = fill()
  await expect(room()).rejects.toBeInstanceOf(SharedMemoryAdmissionError)
  expect(admissions.holds(transport)).toBe(false)
  full.release()
  await room()
  expect(admissions.holds(transport)).toBe(true)
  await sleep.dispose()
})

test("a process that dies while its launch waits for memory stops waiting", async () => {
  const { admissions, sleep, transport, room, revokers, die, fill, reserved } = launchFixture()
  await sleep.load()
  const booting = new SleepControl(new SharedArrayBuffer(SLEEP_CONTROL_BYTES))
  admissions.gate.track(booting, () => {})
  const full = fill()
  const waiting = room()
  expect(revokers.size).toBe(1)
  die()
  await expect(waiting).rejects.toThrow("process exited")
  expect(revokers.size).toBe(0)
  full.release()
  expect(admissions.holds(transport)).toBe(false)
  expect(reserved()).toBe(0)
  await sleep.dispose()
})
