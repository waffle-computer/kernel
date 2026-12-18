import { hostErrorErrno } from "../proc/abi/host-error.js"
import { createRuntime } from "../runtime.js"
import {
  installMaskedPollGuests,
  runMaskedPollGuest,
  type MaskedPollBinary,
  type MaskedPollOutcome,
} from "./fixtures/masked-poll-run.js"

const MAX_MEMORY_PAGES = 65_536
/** More 4 GiB memories than any engine's address space holds. */
const MEMORY_ATTEMPTS = 65_536

/**
 * @browserEntry The errno the host imports give for the error this engine throws once no more
 * memory fits.
 * Engines throw different things here, so only a real failure shows that each one is recognized.
 */
export function failedAllocationErrno(): { readonly thrown: string; readonly errno?: number } {
  const held: WebAssembly.Memory[] = []
  try {
    while (held.length < MEMORY_ATTEMPTS)
      held.push(new WebAssembly.Memory({ initial: MAX_MEMORY_PAGES, maximum: MAX_MEMORY_PAGES }))
  } catch (error) {
    return { thrown: String(error), errno: hostErrorErrno(error) }
  }
  return { thrown: "nothing" }
}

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
