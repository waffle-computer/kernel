import { afterEach, expect, test } from "bun:test"
import { bounded } from "../testing/page-runner/driver.js"
import { RuntimeQuotaHarness } from "./fixtures/main-spare-harness.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { withRestoreShell } from "./sleep-restore-shell.js"

useGlobalWorkerRestore(afterEach)

// The page cannot close after this, so the test has a file, and with it a process, of its own.

const PREVIEW1 = "waffle-preview1"
const HANG_MS = 30_000

/** Every Worker the page starts, so that the test can end those that a failed disposal keeps. */
function trackWorkers(started: Worker[]): () => void {
  return swapGlobalWorker(
    class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        started.push(this)
      }
    },
  )
}

test("a program whose Worker refuses to stop as it falls asleep fails its command and says why", async () => {
  const refusal = new Error("Worker refused to stop")
  const quota = new RuntimeQuotaHarness()
  const started: Worker[] = []
  const restore = trackWorkers(started)
  const errors: unknown[] = []
  let failure: unknown
  let reported: unknown[] = []
  try {
    const page = withRestoreShell(
      async ({ command }) => {
        quota.terminateFailure = ({ name }) => (name === PREVIEW1 ? refusal : undefined)
        const failed = command.result.catch((error: unknown) => error)
        failure = await bounded(failed, HANG_MS, "the command's failure")
        reported = errors.slice()
      },
      { quota, onError: (error) => errors.push(error) },
    )
    const disposal: unknown = await page.catch((error: unknown) => error)
    expect(failure).toMatchObject({
      message: "process physical retirement failed",
      cause: refusal,
    })
    expect(new Set(reported)).toEqual(new Set([refusal]))
    expect(disposal).toBeInstanceOf(AggregateError)
    const reasons = (disposal as AggregateError).errors.flat(Infinity)
    expect(Bun.inspect(reasons)).toContain(refusal.message)
    expect(Bun.inspect(reasons)).not.toContain("native consumers remain pending")
  } finally {
    restore()
    quota.releaseAll()
    for (const entry of quota.tracked) entry.completePhysicalExit()
    for (const worker of started) worker.terminate()
  }
}, 60_000)
