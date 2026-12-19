import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import type { ThreadImageRecord } from "../browser/process-broker/image-records.js"
import { PipeReturns } from "../browser/process-broker/pipes/returns.js"
import { WorkerImage } from "../browser/process-broker/worker-image.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { ChargeState } from "../memory/shared-guest.js"
import { LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { awaitWord, GO, NEVER, spawnThread, threaded } from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

// A closed pipe's buffer is used again only once every thread that may still touch it is reported:
// stopped, or never proven stopped. A missing report holds the buffer for good, and a wrong one
// gives it away too early.

const Report = { STOPPED: "stopped", UNPROVEN: "unproven" } as const
type Report = (typeof Report)[keyof typeof Report]

interface ThreadStop {
  readonly name: string
  /** The thread returns by itself. Otherwise its process's exit stops it. */
  readonly returns: boolean
  /** The page hears the Worker's proof of the thread's end. */
  readonly proof: boolean
  /** The Worker's own exit is proven. */
  readonly exits: boolean
  readonly report: Report
}

const stops: readonly ThreadStop[] = [
  {
    name: "returned",
    returns: true,
    proof: true,
    exits: true,
    report: Report.STOPPED,
  },
  {
    name: "returned, and whose Worker's exit is not proven",
    returns: true,
    proof: true,
    exits: false,
    report: Report.STOPPED,
  },
  {
    name: "returned without a proof of its end",
    returns: true,
    proof: false,
    exits: true,
    report: Report.STOPPED,
  },
  {
    name: "returned without any proof",
    returns: true,
    proof: false,
    exits: false,
    report: Report.UNPROVEN,
  },
  {
    name: "runs when its process exits",
    returns: false,
    proof: true,
    exits: true,
    report: Report.STOPPED,
  },
  {
    name: "runs when its process exits, and whose Worker's exit is not proven",
    returns: false,
    proof: true,
    exits: false,
    report: Report.UNPROVEN,
  },
]

/** Notes what the page reports for each thread it launches. */
function watchReports() {
  const reports = new Map<ThreadImageRecord, Report[]>()
  const { imageMapped, imageStopped, imageUnproven } = PipeReturns.prototype
  const note = (image: object, report: Report) =>
    reports.get(image as ThreadImageRecord)?.push(report)
  const mapped = spyOn(PipeReturns.prototype, "imageMapped").mockImplementation(function (
    this: PipeReturns,
    ...image
  ) {
    // Only a process's main image names the pipes it inherits.
    if (image[3] === undefined) reports.set(image[1] as ThreadImageRecord, [])
    imageMapped.apply(this, image)
  })
  const stopped = spyOn(PipeReturns.prototype, "imageStopped").mockImplementation(function (
    this: PipeReturns,
    root,
    image,
  ) {
    note(image, Report.STOPPED)
    imageStopped.call(this, root, image)
  })
  const unproven = spyOn(PipeReturns.prototype, "imageUnproven").mockImplementation(function (
    this: PipeReturns,
    root,
    image,
  ) {
    note(image, Report.UNPROVEN)
    imageUnproven.call(this, root, image)
  })
  const restore = () => {
    for (const spy of [mapped, stopped, unproven]) spy.mockRestore()
  }
  /** What was reported for each thread, in the order they were launched. */
  const reported = () => Array.from(reports.values(), (each) => each.join("+")).join()
  return { reports, reported, restore }
}

/** The exits of the Workers of `threads` are never proven. Every other Worker keeps its proof. */
function withholdExits(threads: () => readonly ThreadImageRecord[]): () => void {
  const { detachExitObserver } = WorkerImage.prototype
  const spy = spyOn(WorkerImage.prototype, "detachExitObserver").mockImplementation(function (
    this: WorkerImage,
  ) {
    const detached = detachExitObserver.call(this)
    if (!threads().some(({ worker }) => worker.image === this)) return detached
    const whenExited = (settled: (proven: boolean) => void) => settled(false)
    return Object.assign(detached, { observer: { whenExited } })
  })
  return () => spy.mockRestore()
}

let launch: LaunchObserver
let cleanups: (() => void)[] = []
beforeEach(() => {
  launch = new LaunchObserver()
  const errors = spyOn(console, "error").mockImplementation(() => {})
  cleanups = [() => errors.mockRestore()]
})
afterEach(async () => {
  await launch.dispose()
  for (const cleanup of cleanups) cleanup()
})
useGlobalWorkerRestore(afterEach)

test.each(stops)(
  "a thread that $name is reported once",
  async ({ returns, proof, exits, report }) => {
    const { reports, reported, restore } = watchReports()
    cleanups.push(restore)
    if (!exits) cleanups.push(withholdExits(() => Array.from(reports.keys())))
    if (!proof)
      launch.images.hold = (message) => {
        const { type } = message as { type?: unknown }
        return type === WorkerMessageType.THREAD_ENDED ? new Promise<void>(() => {}) : undefined
      }
    const guest = await threaded(spawnThread() + awaitWord(GO), awaitWord(NEVER))
    const command = await launch.start(guest)
    await eventually(() => launch.waitOf(launch.sibling!)?.address, NEVER)
    expect(reports.size).toBe(1)
    expect(reported()).toBe("")
    if (returns) {
      launch.images.signal(NEVER)
      await eventually(reported, report)
    }
    launch.images.signal(GO)
    expect((await command.result).exit).toMatchObject({ code: 0 })
    await eventually(reported, report)
    await launch.dispose()
    expect(reported()).toBe(report)
  },
  TEST_CAP_MS,
)

test(
  "a thread whose start the page could not post is reported once",
  async () => {
    const { reported, restore } = watchReports()
    cleanups.push(restore)
    const command = launch.start(await threaded(awaitWord(GO) + spawnThread() + spawnThread(), ""))
    await eventually(() => launch.images.memories.size, 1)
    launch.images.refusedThreadPosts = 1
    launch.images.signal(GO)
    expect((await launch.program.settled(await command)).exit).toMatchObject({ code: 0 })
    // The second thread starts.
    expect(reported()).toBe([Report.STOPPED, Report.STOPPED].join())
  },
  TEST_CAP_MS,
)

test(
  "a start the page could not post ends once, also when its Worker's exit is not proven",
  async () => {
    const { reports, reported, restore } = watchReports()
    // The second thread. After an exit without a proof the process gets no new one.
    const refused = () => Array.from(reports.keys()).slice(1)
    const terminations = spyOn(WorkerImage.prototype, "terminate")
    const unhandled: unknown[] = []
    const note = (reason: unknown) => void unhandled.push(reason)
    process.on("unhandledRejection", note)
    cleanups.push(restore, withholdExits(refused))
    cleanups.push(() => terminations.mockRestore())
    cleanups.push(() => void process.off("unhandledRejection", note))
    const command = launch.start(await threaded(awaitWord(GO) + spawnThread() + spawnThread(), ""))
    await eventually(() => launch.images.memories.size, 1)
    launch.images.onThreadBootstrap = () => (launch.images.refusedThreadPosts = 1)
    launch.images.signal(GO)
    expect((await (await command).result).exit).toMatchObject({ code: 0 })
    const phases = () => launch.program.backings().map(({ phase }) => phase)
    await eventually(() => phases().join(), ChargeState.Debt)
    const [image] = refused().map(({ worker }) => worker.image)
    expect(terminations.mock.contexts.filter((each) => each === image)).toHaveLength(1)
    expect(reported()).toBe([Report.STOPPED, Report.STOPPED].join())
    expect(unhandled).toEqual([])
  },
  TEST_CAP_MS,
)
