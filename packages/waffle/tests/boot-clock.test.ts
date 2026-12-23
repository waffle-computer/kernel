import { expect, onTestFinished, test } from "bun:test"
import {
  alignBootClock,
  bootEpochNs,
  installBootEpoch,
  sinceBootNs,
  unixNowNs,
} from "../core/control/boot-clock.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime, type Runtime, type RuntimeOptions } from "../runtime.js"
import {
  BOOT_CLOCK_PARENT,
  BOOT_CLOCK_START,
  BOOT_CLOCK_TIMERS,
  RelayLayout,
  runBootClockCases,
  TimerLayout,
  type WorstClockError,
} from "./fixtures/boot-clock-e2e.js"
import { compileBootClockGuests } from "./fixtures/boot-clock-guests.js"
import { collectClockErrors } from "./fixtures/clock-errors.js"
import type { ScriptedClockErrors, ScriptedClockStart } from "./fixtures/scripted-clock-worker.js"
import { restoreBootEpoch } from "./fixtures/restore-boot-epoch.js"
import { SKEW_PARAMETER } from "./fixtures/skewed-origin.js"

const HANG_CAP_MS = 120_000
const HOUR_NS = 3_600_000_000_000n
const NS_PER_MS = 1_000_000n

interface BootOptions {
  readonly workers?: RuntimeOptions["workers"]
  readonly worstError?: WorstClockError
  /** Change what a guest printed before the cases check it. */
  readonly tamper?: (path: string, stdout: DataView) => void
}

/** `runtime`, except that `tamper` sees each guest's stdout first. */
function tampered(runtime: Runtime, tamper: NonNullable<BootOptions["tamper"]>): Runtime {
  const run: Runtime["run"] = async (path, args, options) => {
    const result = await runtime.run(path, args, options)
    const { buffer, byteOffset, byteLength } = result.stdout.bytes
    tamper(path, new DataView(buffer, byteOffset, byteLength))
    return result
  }
  return {
    run,
    filesystem: runtime.filesystem,
    registerAdapter: runtime.registerAdapter.bind(runtime),
    registerProgram: runtime.registerProgram.bind(runtime),
  } as Partial<Runtime> as Runtime
}

async function bootCases({ workers, worstError, tamper }: BootOptions = {}) {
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
  const start = {
    bytes: guests.get(BOOT_CLOCK_START)!,
    preview1: workers?.preview1 ?? new URL("../browser/preview1-worker.ts", import.meta.url),
  }
  const seen = tamper ? tampered(runtime, tamper) : runtime
  return runBootClockCases(seen, bootedAt, start, worstError)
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
    expect(await bootCases()).toMatchObject({ violations: [] })
  },
  HANG_CAP_MS,
)

test.each([-5_000, 5_000])(
  "guests and the process owner %d ms off read the kernel's clock from their first instruction",
  async (skewMs) => {
    const clockErrors = collectClockErrors()
    onTestFinished(() => clockErrors.close())
    const report = await bootCases({
      workers: {
        preview1: skewedWorker("preview1", skewMs),
        processOwner: skewedWorker("process-owner", skewMs),
      },
      worstError: clockErrors.worst,
    })
    expect(report).toMatchObject({ violations: [] })
    // Two launches at least reported how well they know their clocks.
    expect(clockErrors.worst()).toBeGreaterThan(0n)
  },
  HANG_CAP_MS,
)

/** Put the child's first reading this far ahead of the parent's, and lose the timerfd's expiration. */
const DISORDER_NS = 60_000n * NS_PER_MS
function breakReadings(path: string, stdout: DataView): void {
  if (path === BOOT_CLOCK_TIMERS) stdout.setBigUint64(TimerLayout.TIMERFD_EXPIRATIONS, 0n, true)
  if (path !== BOOT_CLOCK_PARENT) return
  const first = stdout.getBigUint64(RelayLayout.CHILD_FIRST, true)
  stdout.setBigUint64(RelayLayout.CHILD_FIRST, first + DISORDER_NS, true)
}
const LOST_EXPIRATION = "the timerfd read returns its expiration"
const DISORDER = expect.stringContaining("a reading after the child's pipe write is not below")

test.each([
  ["no reported clock error", undefined, [LOST_EXPIRATION, DISORDER]],
  ["a reported clock error that is too small", DISORDER_NS / 4n, [LOST_EXPIRATION, DISORDER]],
  ["a reported clock error as large", DISORDER_NS, [LOST_EXPIRATION]],
] as const)(
  "with %s, only a disagreement between two Workers can be excused",
  async (_, errorNs, violations) => {
    const worstError = errorNs === undefined ? undefined : () => errorNs
    const report = await bootCases({ tamper: breakReadings, worstError })
    expect(report.violations).toEqual([...violations])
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

/** Report nothing left on the POSIX timer after its deadline, and on the timerfd before its own. */
function runOutTimers(path: string, stdout: DataView): void {
  if (path !== BOOT_CLOCK_TIMERS) return
  const read = (at: number) => stdout.getBigUint64(at, true)
  const write = (at: number, ns: bigint) => stdout.setBigUint64(at, ns, true)
  write(TimerLayout.POSIX_REMAINING, 0n)
  write(TimerLayout.TIMERFD_REMAINING, 0n)
  const late = read(TimerLayout.POSIX_DEADLINE) + 100n * NS_PER_MS
  write(TimerLayout.POSIX_BEFORE, late)
  write(TimerLayout.POSIX_AFTER, late)
  write(TimerLayout.POSIX_EXPIRED, late)
  const early = read(TimerLayout.TIMERFD_DEADLINE) - 100n * NS_PER_MS
  write(TimerLayout.TIMERFD_BEFORE, early)
  write(TimerLayout.TIMERFD_AFTER, early)
}

test(
  "a timer may have nothing left once its deadline has passed, but not before",
  async () => {
    const { violations } = await bootCases({ tamper: runOutTimers })
    expect(violations).toEqual([
      expect.stringContaining("the filesystem kernel's clock is not ahead of the guest's"),
    ])
  },
  HANG_CAP_MS,
)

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

test("a launch asks a slow kernel for 5 ms past its first answer, then moves only as far as it knows", async () => {
  // 90 ms ahead; the bounds say 89.6 to 90.6 ms, less or more 40 us of coarsening.
  const errors = await alignedErrors({ skewMs: 90, outUs: 400, backUs: 600 })
  expect(errors).toEqual({ sinceBoot: 440_000n, unix: 440_000n, rounds: 6 })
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
    restoreBootEpoch(booted)
  }
  // The rest of the realm's tests get the clock this one found.
  alignBootClock(() => {
    throw new Error("the restored clock asked a kernel")
  })
  expect(() => installBootEpoch(0n)).toThrow(RangeError)
})
