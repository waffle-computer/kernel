import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { LATE_FAILURE_CHANNEL, LateFailure } from "./fixtures/late-failure.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

const HANG_CAP_MS = 60_000
const POLL_MS = 5
const PROGRAM = "/bin/idle-thread"

/** The words the guest's main thread waits on: for its second thread, then for its exit. */
export interface IdleThreadGuest {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly next: number
  readonly finish: number
}

export interface IdleFailureOutcome {
  readonly failure: LateFailure
  readonly reported: boolean
  /** The second thread ran on another Worker than the one that failed. */
  readonly movedOn: boolean
  readonly exit: unknown
}

async function until(reached: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + HANG_CAP_MS
  while (!reached()) {
    if (performance.now() > deadline) throw new Error(`hang cap: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

/** Let a program's first thread end, fail its idle Worker, then start its second thread. */
async function failIdleWorker(
  guest: IdleThreadGuest,
  failure: LateFailure,
): Promise<IdleFailureOutcome> {
  const images = new ThreadImageWorkers()
  const restore = images.install()
  const errors: string[] = []
  const preview1 = new URL("/late-failure-worker.js", location.href)
  const runtime = createThreadRuntime(false, errors, undefined, preview1)
  const failures = new BroadcastChannel(LATE_FAILURE_CHANNEL)
  try {
    const source = async () => guest.bytes
    const programs = [{ path: PROGRAM, source }]
    await installPrograms(runtime, [defineProgramPackage({ name: "idle-thread", programs })])
    const command = runtime.spawn(PROGRAM)
    const service = await runtime.processes()
    await until(() => images.launches.length === 1, "first thread")
    const { worker } = images.launches[0]!
    await until(() => service.isIdleWorker(worker), "idle Worker")
    failures.postMessage(failure)
    await until(() => images.stopped.has(worker), "stop of the failed Worker")
    images.signal(guest.next)
    await until(() => images.launches.length === 2, "second thread")
    images.signal(guest.finish)
    const { exit } = await command.result
    return {
      failure,
      reported: errors.some((error) => error.includes(`late ${failure}`)),
      movedOn: images.launches[1]!.worker !== worker,
      exit,
    }
  } finally {
    failures.close()
    await runtime.dispose().finally(restore)
  }
}

/**
 * @browserEntry Fails a Worker that waits for its process's next thread, once with a rejection
 * nobody handles and once with an uncaught error. A browser tells the page nothing of the first.
 */
export async function runIdleThreadWorker(guest: IdleThreadGuest): Promise<IdleFailureOutcome[]> {
  const outcomes: IdleFailureOutcome[] = []
  for (const failure of Object.values(LateFailure))
    outcomes.push(await failIdleWorker(guest, failure))
  return outcomes
}
