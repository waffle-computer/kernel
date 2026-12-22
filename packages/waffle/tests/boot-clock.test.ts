import { expect, onTestFinished, test } from "bun:test"
import {
  bootEpochNs,
  installBootEpoch,
  sinceBootNs,
  unixNowNs,
} from "../core/control/boot-clock.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { runBootClockCases } from "./fixtures/boot-clock-e2e.js"
import { compileBootClockGuests } from "./fixtures/boot-clock-guests.js"
import type { SkewedClockMessage, SkewedClockStart } from "./fixtures/skewed-clock-worker.js"

const HANG_CAP_MS = 120_000
const HOUR_NS = 3_600_000_000_000n
const NS_PER_MS = 1_000_000n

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

/** Start a Worker whose origin is `skewMs` late, align it to this realm, and read its clocks. */
async function skewedReadings(skewMs: number) {
  const worker = new Worker(new URL("./fixtures/skewed-clock-worker.ts", import.meta.url))
  onTestFinished(() => worker.terminate())
  const { promise, resolve, reject } = Promise.withResolvers<{ sinceBoot: bigint; unix: bigint }>()
  worker.onerror = (event) => reject(new Error(event.message))
  worker.onmessage = ({ data }: MessageEvent<SkewedClockMessage>) => {
    if (data === "ask") worker.postMessage(sinceBootNs())
    else resolve(data)
  }
  const start: SkewedClockStart = { skewMs, epoch: bootEpochNs() }
  worker.postMessage(start)
  const readings = await promise
  // The Worker read between these, so a clock that agrees is behind by the reply's delivery at most.
  return { bootLag: sinceBootNs() - readings.sinceBoot, unixLag: unixNowNs() - readings.unix }
}

/** A round trip between threads on a loaded machine; every skew below is well past it. */
const DELIVERY_NS = 40_000_000n

test.each([-90, 90])("a Worker paused %d ms at its start keeps both clocks", async (skewMs) => {
  const { bootLag, unixLag } = await skewedReadings(skewMs)
  expect(bootLag).toBeGreaterThan(-DELIVERY_NS)
  expect(bootLag).toBeLessThan(DELIVERY_NS)
  expect(unixLag).toBeGreaterThan(-DELIVERY_NS)
  expect(unixLag).toBeLessThan(DELIVERY_NS)
})

test.each([-3_600_000, 3_600_000])(
  "after the wall clock moves %d ms, a new Worker keeps the boot clock and takes the new wall clock",
  async (skewMs) => {
    const { bootLag, unixLag } = await skewedReadings(skewMs)
    expect(bootLag).toBeGreaterThan(-DELIVERY_NS)
    expect(bootLag).toBeLessThan(DELIVERY_NS)
    const moved = unixLag + BigInt(skewMs) * NS_PER_MS
    expect(moved).toBeGreaterThan(-DELIVERY_NS)
    expect(moved).toBeLessThan(DELIVERY_NS)
  },
)

test("a realm whose wall clock was set back since boot counts on from zero", async () => {
  const booted = bootEpochNs()
  try {
    installBootEpoch(unixNowNs() + HOUR_NS)
    const first = sinceBootNs()
    expect(first).toBeGreaterThanOrEqual(0n)
    expect(first).toBeLessThan(HOUR_NS)
    await Bun.sleep(2)
    expect(sinceBootNs()).toBeGreaterThan(first)
  } finally {
    installBootEpoch(booted)
  }
  expect(() => installBootEpoch(0n)).toThrow(RangeError)
})
