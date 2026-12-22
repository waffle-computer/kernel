import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import {
  BOOT_CLOCK_START,
  runBootClockCases,
  type BootClockReport,
} from "./fixtures/boot-clock-e2e.js"
import { collectClockErrors } from "./fixtures/clock-errors.js"
import { SKEW_PARAMETER } from "./fixtures/skewed-origin.js"

/** How late each kind of Worker's `performance.timeOrigin` is, in milliseconds. */
interface WorkerSkews {
  readonly fs: number
  readonly owner: number
  readonly guest: number
}

/**
 * Origins a browser really hands out. A Worker paused between the browser's wall-clock and
 * monotonic reads is off by the pause, either way; setting the wall clock, or a machine that slept,
 * moves every Worker started later.
 */
const SKEWS: Readonly<Record<string, WorkerSkews>> = {
  none: { fs: 0, owner: 0, guest: 0 },
  "paused guests and owner": { fs: 0, owner: 5, guest: 5 },
  "wall clock set forward, then back": { fs: 0, owner: 5_000, guest: -5_000 },
  "wall clock set back before boot": { fs: -5_000, owner: 0, guest: 0 },
}

function workerSources(skews: WorkerSkews) {
  return {
    fs: `/skewed-fs-worker.js?${SKEW_PARAMETER}=${skews.fs}`,
    preview1: `/skewed-preview1-worker.js?${SKEW_PARAMETER}=${skews.guest}`,
    notification: "/notification-worker.js",
    processOwner: `/skewed-process-owner-worker.js?${SKEW_PARAMETER}=${skews.owner}`,
  }
}

/**
 * @browserEntry Runs the boot-clock cases on real browser Workers: guests started at different
 * times read one CLOCK_MONOTONIC that agrees with `/proc` and orders pipe traffic causally, also
 * when the browser gives the Workers origins that disagree.
 */
export async function runBootClockBrowser(
  guests: Readonly<Record<string, Uint8Array<ArrayBuffer>>>,
): Promise<Record<string, BootClockReport>> {
  const reports: Record<string, BootClockReport> = {}
  for (const [name, skews] of Object.entries(SKEWS)) reports[name] = await bootOnce(guests, skews)
  return reports
}

async function bootOnce(
  guests: Readonly<Record<string, Uint8Array<ArrayBuffer>>>,
  skews: WorkerSkews,
): Promise<BootClockReport> {
  const workers = workerSources(skews)
  const clockErrors = collectClockErrors()
  const runtime = createRuntime({
    workers,
    filesystem: { storage: "memory" },
  })
  let bootedAt = performance.now()
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "boot-clock-browser",
        programs: Object.entries(guests).map(([path, bytes]) => ({
          path,
          source: async () => bytes,
        })),
      }),
    ])
    // A kernel whose wall clock was set back counts from its own start, which this is past.
    if (skews.fs !== 0) bootedAt = performance.now()
    const start = { bytes: guests[BOOT_CLOCK_START]!, preview1: workers.preview1 }
    const report = await runBootClockCases(runtime, bootedAt, start, clockErrors.worst)
    return Object.assign(report, { worstErrorNs: String(clockErrors.worst()) })
  } finally {
    clockErrors.close()
    await runtime.dispose()
  }
}
