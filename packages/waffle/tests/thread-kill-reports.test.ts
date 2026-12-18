import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { attachPipePublicationRegistry } from "../proc/pipes.js"
import { readOutcome } from "../proc/outcome.js"
import { workerProcessPipeRegistry } from "../proc/worker-client.js"
import { Gate, LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { awaitWord, GO, NEVER, spawnThread, threaded } from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

// A kill revokes what a starting thread still needs. The thread then fails at whichever step it
// had reached, and only a thread of a process that goes on is worth a report.

let launch: LaunchObserver
let errors: Mock<typeof console.error>
beforeEach(() => {
  launch = new LaunchObserver()
  errors = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(async () => {
  await launch.dispose()
  errors.mockRestore()
})
useGlobalWorkerRestore(afterEach)

const reports = () => errors.mock.calls.map((call) => call.map(String).join(" "))

/** What a kill revokes, and how a thread that starts without it fails. */
const losses = [
  {
    lost: "its process's pipes",
    message: "pipe process is revoked",
    revoke() {
      const { runtimeProcess } = launch.sibling!
      const registry = workerProcessPipeRegistry(runtimeProcess!)!
      attachPipePublicationRegistry(registry).revoke(runtimeProcess!.pid)
    },
  },
  {
    lost: "its filesystem lane",
    message: "Filesystem owner was terminated or replaced",
    workers: { preview1: new URL("./fixtures/lost-lane-thread-worker.ts", import.meta.url).href },
  },
]

/** Start a thread without `loss`, and hold its failure back from the page. */
async function failedStart(loss: (typeof losses)[number]) {
  const release = Promise.withResolvers<void>()
  let failure: string | undefined
  launch.images.hold = (data) => {
    const message = data as { readonly type?: unknown; readonly error?: string } | null
    if (message?.type !== WorkerMessageType.THREAD_RETURNED) return
    failure = message.error ?? "no error"
    return release.promise
  }
  const command = await launch.start(
    await threaded(spawnThread() + awaitWord(GO), awaitWord(NEVER)),
    Gate.BOOTSTRAP,
    [],
    loss.workers,
  )
  await eventually(() => launch.held(), true)
  loss.revoke?.()
  launch.release()
  await eventually(() => failure !== undefined, true)
  expect(failure).toContain(loss.message)
  return { command, release: release.resolve }
}

for (const loss of losses) {
  test(
    `a thread that starts without ${loss.lost} is not reported once its process is killed`,
    async () => {
      const { command, release } = await failedStart(loss)
      void command.kill()
      await eventually(() => readOutcome(launch.signals.outcome)?.kind, "signaled")
      release()
      expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "signaled" })
      expect(reports()).toEqual([])
    },
    TEST_CAP_MS,
  )

  test(
    `a thread that starts without ${loss.lost} is reported while its process goes on`,
    async () => {
      const { command, release } = await failedStart(loss)
      release()
      await eventually(() => reports().some((report) => report.includes(loss.message)), true)
      expect(readOutcome(launch.signals.outcome)).toBeNull()
      void command.kill()
      await launch.program.settled(command)
    },
    TEST_CAP_MS,
  )
}
