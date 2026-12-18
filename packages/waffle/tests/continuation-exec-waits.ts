import { Signal } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import type { RunningCommand } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import {
  assertContinuationSuccess,
  CONTINUATION_DEADLINE_MS,
  CONTINUATION_PATH,
  type ContinuationCase,
  withContinuation,
} from "./continuation-fork-cases.js"
import { check } from "./continuation-fork-stop-observe.js"
import { threadedHost } from "./continuation-threaded.js"

/** The program the guests exec. Its file appears only once the page finished its download. */
const LATER = "/bin/later"
/** The guest makes it once its signals came during the wait and must not have ended it. */
const SIGNALLED = "/signalled"
/** Enough for a signal to wrongly end the wait. */
const KEPT_MS = 200
const POLL_MS = 5

interface ExecWait {
  readonly name: string
  /** The page interrupts the guest. Otherwise the guest signals its own thread or child. */
  readonly fromPage?: boolean
  /** The signal lets go of the first download. Otherwise that one download serves the exec. */
  readonly ends?: boolean
  readonly requests: number
}

const waits: readonly ExecWait[] = [
  { name: "exec-wait-unchanged", fromPage: true, ends: true, requests: 2 },
  { name: "exec-wait-jump", fromPage: true, ends: true, requests: 2 },
  { name: "exec-wait-exit", fromPage: true, ends: true, requests: 1 },
  { name: "exec-wait-thread", ends: true, requests: 2 },
  { name: "exec-wait-child", ends: true, requests: 2 },
  { name: "exec-wait-restart", fromPage: true, requests: 1 },
  { name: "exec-wait-job", requests: 1 },
  { name: "exec-wait-often", requests: 1 },
  { name: "exec-wait-stop", requests: 1 },
  { name: "exec-wait-kept", requests: 1 },
]

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  })
}

export const execWaitCases: readonly ContinuationCase[] = waits.map((wait) => ({
  name: "threaded " + wait.name,
  async run(host) {
    const guest = threadedHost(host)
    const result = await withContinuation(guest, async (runtime) => {
      const { filesystem } = runtime
      let input!: ReadableStreamDefaultController<Uint8Array>
      const stdin = new ReadableStream<Uint8Array>({ start: (opened) => void (input = opened) })
      const requests: AbortSignal[] = []
      let command: RunningCommand | undefined
      const signalled = async () => {
        while (!(await filesystem.stat(SIGNALLED).catch(() => undefined)))
          await new Promise((resolve) => setTimeout(resolve, POLL_MS))
        await new Promise((resolve) => setTimeout(resolve, KEPT_MS))
      }
      filesystem.registerLazyPaths({ paths: [LATER] }, async (path, signal) => {
        requests.push(signal)
        input.enqueue(new Uint8Array(1))
        if (requests.length === 1) {
          if (wait.fromPage) await command!.signal(Signal.SIGINT)
          await (wait.ends ? aborted(signal) : Promise.race([signalled(), aborted(signal)]))
        }
        const program = { path, source: async () => guest.source, prepared: guest.prepared }
        await installPrograms(runtime, [
          defineProgramPackage({ name: "later", programs: [program] }),
        ])
      })
      command = runtime.spawn(CONTINUATION_PATH, [wait.name], { stdin })
      const ended = await bounded(command.result, CONTINUATION_DEADLINE_MS, wait.name)
      check(
        requests.length === wait.requests && requests[0]!.aborted === Boolean(wait.ends),
        `${wait.name} asked for its program ${requests.length} times`,
      )
      return ended
    })
    assertContinuationSuccess(wait.name, result)
  },
}))
