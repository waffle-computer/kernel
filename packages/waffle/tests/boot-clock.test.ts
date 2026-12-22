import { expect, onTestFinished, test } from "bun:test"
import {
  bootEpochNs,
  installBootEpoch,
  sinceBootNs,
  unixNowNs,
} from "../core/control/boot-clock.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime, type RuntimeOptions } from "../runtime.js"
import { BOOT_CLOCK_START, runBootClockCases } from "./fixtures/boot-clock-e2e.js"
import { compileBootClockGuests } from "./fixtures/boot-clock-guests.js"
import type { ScriptedClockErrors, ScriptedClockStart } from "./fixtures/scripted-clock-worker.js"
import { SKEW_PARAMETER } from "./fixtures/skewed-origin.js"

const HANG_CAP_MS = 120_000
const HOUR_NS = 3_600_000_000_000n
const NS_PER_MS = 1_000_000n

async function bootCases(workers: RuntimeOptions["workers"]) {
  const guests = await compileBootClockGuests()
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    ...(workers ? { workers } : {}),
  })
  onTestFinished(() => runtime.dispose())
  const bootedAt = performance.now()
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "boot-clock",
      programs: Array.from(guests, ([path, bytes]) => ({ path, source: async () => bytes })),
    }),
  ])
  return runBootClockCases(runtime, bootedAt, {
    bytes: guests.get(BOOT_CLOCK_START)!,
    preview1: workers?.preview1 ?? new URL("../browser/preview1-worker.ts", import.meta.url),
  })
}

function skewedWorker(name: string, ms: number): () => Worker {
  const env = { ...process.env, [SKEW_PARAMETER]: String(ms) }
  return () =>
    new Worker(new URL(`./fixtures/skewed-${name}-worker.ts`, import.meta.url), {
      type: "module",
      env,
    })
}

test(
  "every process counts CLOCK_MONOTONIC from runtime boot, as /proc does, in causal order across pipes",
  async () => {
    expect(await bootCases(undefined)).toMatchObject({ violations: [] })
  },
  HANG_CAP_MS,
)

test.each([-5_000, 5_000])(
  "guests and the process owner %d ms off read the kernel's clock from their first instruction",
  async (skewMs) => {
    const report = await bootCases({
      preview1: skewedWorker("preview1", skewMs),
      processOwner: skewedWorker("process-owner", skewMs),
    })
    expect(report).toMatchObject({ violations: [] })
  },
  HANG_CAP_MS,
)

/** What a Worker reads once aligned, minus the kernel's clocks at the same moment, in nanoseconds. */
async function alignedErrors(start: ScriptedClockStart): Promise<ScriptedClockErrors> {
  const worker = new Worker(new URL("./fixtures/scripted-clock-worker.ts", import.meta.url))
  onTestFinished(() => worker.terminate())
  const { promise, resolve, reject } = Promise.withResolvers<ScriptedClockErrors>()
  worker.onerror = (event) => reject(new Error(event.message))
  worker.onmessage = ({ data }: MessageEvent<ScriptedClockErrors>) => resolve(data)
  worker.postMessage(start)
  return promise
}

const OUT_US = 20
const BACK_US = 30
/** The middle of one round's bounds: half of what the answer took longer than the question. */
const MIDDLE_NS = 5_000n

test.each([-90, -5, 5, 90])(
  "a Worker paused %d ms at its start gets both clocks from one quick round",
  async (skewMs) => {
    const errors = await alignedErrors({ skewMs, outUs: OUT_US, backUs: BACK_US })
    expect(errors).toEqual({ sinceBoot: -MIDDLE_NS, unix: -MIDDLE_NS, rounds: 1 })
  },
)

test.each([-3_600_000, -5_000, 5_000, 3_600_000])(
  "after the wall clock moves %d ms, a new Worker keeps the boot clock and takes the new wall clock",
  async (skewMs) => {
    const errors = await alignedErrors({ skewMs, outUs: OUT_US, backUs: BACK_US })
    const unix = BigInt(skewMs) * NS_PER_MS
    expect(errors).toEqual({ sinceBoot: -MIDDLE_NS, unix, rounds: 1 })
  },
)

test("a launch asks a slow kernel for 5 ms past its first answer and keeps the best bounds", async () => {
  const errors = await alignedErrors({ skewMs: 90, outUs: 400, backUs: 600 })
  expect(errors).toEqual({ sinceBoot: -100_000n, unix: -100_000n, rounds: 6 })
})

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
