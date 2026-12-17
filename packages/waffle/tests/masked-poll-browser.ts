import { createRuntime } from "../runtime.js"
import {
  installMaskedPollGuests,
  runMaskedPollGuest,
  type MaskedPollBinary,
  type MaskedPollOutcome,
} from "./fixtures/masked-poll-run.js"

/**
 * @browserEntry Runs the `runtime_proc.ppoll` guests in real browser Workers, as
 * masked-poll.test.ts does in Bun, and returns each guest's outcome.
 */
export async function runMaskedPollBrowser(
  binaries: readonly MaskedPollBinary[],
): Promise<MaskedPollOutcome[]> {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: "/fs-worker.js",
      notification: "/notification-worker.js",
      preview1: "/preview1-worker.js",
      processOwner: "/process-owner-worker.js",
    },
  })
  try {
    await installMaskedPollGuests(runtime, binaries)
    const outcomes: MaskedPollOutcome[] = []
    for (const binary of binaries) outcomes.push(await runMaskedPollGuest(runtime, binary))
    return outcomes
  } finally {
    await runtime.dispose()
  }
}
