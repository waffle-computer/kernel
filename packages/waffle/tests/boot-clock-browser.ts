import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { runBootClockCases, type BootClockReport } from "./fixtures/boot-clock-e2e.js"

/**
 * @browserEntry Runs the boot-clock cases on real browser Workers: guests started at different
 * times read one CLOCK_MONOTONIC that agrees with `/proc` and orders pipe traffic causally.
 */
export async function runBootClockBrowser(
  guests: Readonly<Record<string, Uint8Array<ArrayBuffer>>>,
): Promise<BootClockReport> {
  const runtime = createRuntime({
    workers: {
      fs: "/fs-worker.js",
      preview1: "/preview1-worker.js",
      notification: "/notification-worker.js",
      processOwner: "/process-owner-worker.js",
    },
    filesystem: { storage: "memory" },
  })
  const bootedAt = performance.now()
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
    return await runBootClockCases(runtime, bootedAt)
  } finally {
    await runtime.dispose()
  }
}
