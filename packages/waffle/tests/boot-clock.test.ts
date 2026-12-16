import { expect, onTestFinished, test } from "bun:test"
import { createRuntime } from "../runtime.js"
import { runBootClockCases } from "./boot-clock-cases.js"
import { compileBootClockGuests } from "./fixtures/boot-clock-guests.js"

const LATE_MS = 1500
const HANG_CAP_MS = 120_000

test(
  "every process counts CLOCK_MONOTONIC from runtime boot, as /proc does, in causal order across pipes",
  async () => {
    const guests = await compileBootClockGuests()
    const runtime = createRuntime({ filesystem: { storage: "memory" } })
    const bootedAt = performance.now()
    onTestFinished(() => runtime.dispose())
    const report = await runBootClockCases(runtime, guests, { bootedAt, lateMs: LATE_MS })
    expect(report).toMatchObject({ violations: [] })
  },
  HANG_CAP_MS,
)
