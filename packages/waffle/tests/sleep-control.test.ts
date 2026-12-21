import { expect, test } from "bun:test"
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
