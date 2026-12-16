import { expect, onTestFinished, test } from "bun:test"
import {
  bootEpochNs,
  captureBootEpochNs,
  installBootEpoch,
  sinceBootNs,
} from "../core/control/boot-clock.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { runBootClockCases } from "./fixtures/boot-clock-e2e.js"
import { compileBootClockGuests } from "./fixtures/boot-clock-guests.js"

const HANG_CAP_MS = 120_000
const HOUR_NS = 3_600_000_000_000n

test(
  "every process counts CLOCK_MONOTONIC from runtime boot, as /proc does, in causal order across pipes",
  async () => {
    const guests = await compileBootClockGuests()
    const runtime = createRuntime({ filesystem: { storage: "memory" } })
    const bootedAt = performance.now()
    onTestFinished(() => runtime.dispose())
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "boot-clock",
        programs: Array.from(guests, ([path, bytes]) => ({ path, source: async () => bytes })),
      }),
    ])
    const report = await runBootClockCases(runtime, bootedAt)
    expect(report).toMatchObject({ violations: [] })
  },
  HANG_CAP_MS,
)

test("a realm that started before boot reads zero, never a negative time", () => {
  const booted = bootEpochNs()
  try {
    installBootEpoch(captureBootEpochNs() + HOUR_NS)
    expect(sinceBootNs()).toBe(0n)
    expect(sinceBootNs()).toBe(0n)
  } finally {
    installBootEpoch(booted)
  }
  expect(() => installBootEpoch(0n)).toThrow(RangeError)
})
