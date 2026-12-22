import { expect, test } from "bun:test"
import { hasSleepHooks } from "../browser/worker/sleep-profile.js"
import { participates } from "../browser/process-broker/threads/sleep-control.js"
import { preparedContinuations } from "../core/wasi/preview1-abi-summary.js"
import { PREPARE_SLEEP_EXPORT } from "../memory/wasm-format.js"
import { allocateSharedControl } from "../memory/control.js"
import { SleepControl, SLEEP_CONTROL_BYTES } from "../core/control/sleep.js"
import { inspectDefaultLauncherAbi } from "../core/preview1-abi.js"
import { compileWat } from "./fixtures/preview1-runtime.js"

test("a late pressure cancellation cannot withdraw the next idle wait's token", () => {
  const backing = allocateSharedControl(SLEEP_CONTROL_BYTES)
  const worker = new SleepControl(backing)
  const page = new SleepControl(backing)
  expect(page.waitingSince()).toBeUndefined()
  expect(page.request(1)).toBe(false)
  worker.advertise(123n)
  expect(page.waitingSince()).toBe(123n)
  expect(page.request(1)).toBe(true)
  expect(page.request(2)).toBe(false)
  expect(worker.clear(1)).toBe(true)
  worker.disarm()
  expect(page.waitingSince()).toBeUndefined()
  worker.advertise(456n)
  expect(page.request(2)).toBe(true)
  expect(page.clear(1)).toBe(false)
  expect(worker.requested()).toBe(2)
  worker.disarm()
  expect(page.clear(2)).toBe(true)
  expect(worker.requested()).toBe(0)
})

test("the sleep control rejects truncated views and invalid request tokens", () => {
  expect(() => new SleepControl(allocateSharedControl(SLEEP_CONTROL_BYTES - 1))).toThrow()
  const view = new SleepControl(allocateSharedControl(SLEEP_CONTROL_BYTES))
  view.advertise(0n)
  for (const token of [0, 0.5, 2 ** 32 + 1]) expect(() => view.request(token)).toThrow()
  expect(view.requested()).toBe(0)
})

test("the launcher checks the four opt-in sleep import signatures", async () => {
  const imports = [
    ["sleep_read", 4],
    ["sleep_ppoll", 5],
    ["sleep_reserve", 2],
    ["sleep_resume", 0],
  ] as const
  for (const [name, arity] of imports) {
    for (const count of [arity, arity + 1]) {
      const source = await compileWat(
        name,
        `(module
        (import "runtime_proc" "${name}" (func (param ${"i32 ".repeat(count)}) (result i32)))
        (memory (export "memory") 1 1)
        (func (export "_start")))`,
      )
      expect(inspectDefaultLauncherAbi(source, { rewritten: false }).valid).toBe(count === arity)
    }
  }
})

test("the page reserves a sleep control only for prepared images with a live wait hook", async () => {
  for (const wait of ["", "sleep_read", "sleep_ppoll"]) {
    const hook =
      wait &&
      `(import "runtime_proc" "${wait}" (func (param ${"i32 ".repeat(wait === "sleep_read" ? 4 : 5)}) (result i32)))`
    const bytes = await compileWat(
      "participation.wat",
      `(module
        ${hook}
        (import "runtime_proc" "sleep_reserve" (func (param i32 i32) (result i32)))
        (import "runtime_proc" "sleep_resume" (func (result i32)))
        (func (export "${PREPARE_SLEEP_EXPORT}") (param i32 i32 i32) (result i32) i32.const 0))`,
    )
    const module = new WebAssembly.Module(bytes)
    expect(participates(module)).toBe(false)
    preparedContinuations.add(module)
    expect(hasSleepHooks(module)).toBe(Boolean(wait))
    expect(participates(module)).toBe(Boolean(wait))
  }
})
