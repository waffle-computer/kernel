import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { ThreadEndWaits } from "../browser/process-broker/threads/thread-end.js"
import { WorkerImage } from "../browser/process-broker/worker-image.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import type { RuntimeWorkerMessage } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { RuntimeService, serviceWorkerSource } from "../browser/worker/source.js"
import { settleThread } from "../browser/worker/thread-end.js"
import {
  enterClaimedReleases,
  enterPipeReservation,
  initializeBootstrapClaim,
  pipeReservationOwner,
} from "../core/control/bootstrap-claim.js"
import { outcomeWord } from "../proc/outcome.js"
import { LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  awaitWord,
  GO,
  MAIN_READY,
  NEVER,
  spawnThread,
  threaded,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

// A thread ends on its Worker's `THREAD_ENDED`, before that Worker exits. Everything that was the
// thread's is free by then, and the Worker must never touch it again.

const PATTERN = 0xa5
const QUIET_MS = 150

let launch: LaunchObserver
/** Terminations a test holds back. A failed test must not leave one for the disposal to wait on. */
let heldTerminations: (() => void)[] = []
beforeEach(() => {
  launch = new LaunchObserver()
})
afterEach(() => {
  for (const release of heldTerminations) release()
  heldTerminations = []
  return launch.dispose()
})
useGlobalWorkerRestore(afterEach)

/** Main waits for GO, then exits. Its one thread returns on NEVER. */
async function waitingThread() {
  const command = await launch.start(
    await threaded(spawnThread() + awaitWord(GO), awaitWord(NEVER)),
  )
  await eventually(() => launch.waitOf(launch.main!)?.address, GO)
  await eventually(() => launch.waitOf(launch.sibling!)?.address, NEVER)
  const [worker] = launch.images.tids.keys()
  return { command, worker: worker! }
}

/** Keep `worker` running after the page asks to terminate it. */
function holdTermination(worker: Worker) {
  const terminate = worker.terminate.bind(worker)
  let asked = false
  const released = Promise.withResolvers<void>()
  heldTerminations.push(released.resolve)
  worker.terminate = (() => {
    asked = true
    return released.promise.then(terminate)
  }) as typeof worker.terminate
  return { asked: () => asked, release: released.resolve }
}

/** Replace what the page sees of `worker`'s messages of one type. */
function rewrite(
  worker: Worker,
  type: RuntimeWorkerMessage["type"],
  deliver: (
    event: MessageEvent<RuntimeWorkerMessage>,
    receive: (event: MessageEvent) => void,
  ) => void,
) {
  const receive = worker.onmessage!.bind(worker)
  worker.onmessage = (event: MessageEvent<RuntimeWorkerMessage>) => {
    if (event.data.type === type) deliver(event, receive)
    else receive(event)
  }
}

async function finish(command: Awaited<ReturnType<LaunchObserver["start"]>>) {
  launch.images.signal(GO)
  expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
}

/** Every buffer the page gave the thread alone. */
function threadBuffers(): SharedArrayBuffer[] {
  const { copyControl, filesystem, parkLane, processOwner, socketLane } = launch.sibling!
  const buffers = [parkLane, copyControl, filesystem.sab, processOwner?.lane, processOwner?.body]
  return buffers.concat(socketLane?.lane).filter((buffer) => buffer !== undefined)
}

describe("a thread that returned", () => {
  test(
    "ends before its Worker exits, and that Worker never writes to its buffers again",
    async () => {
      const { command, worker } = await waitingThread()
      const termination = holdTermination(worker)
      launch.images.signal(NEVER)
      await eventually(termination.asked, true)
      const views = threadBuffers().map((buffer) => new Uint8Array(buffer))
      expect(views.length).toBeGreaterThanOrEqual(5)
      for (const view of views) view.fill(PATTERN)
      await Bun.sleep(QUIET_MS)
      expect(launch.images.closed.has(worker)).toBe(false)
      for (const view of views) expect(view.every((byte) => byte === PATTERN)).toBe(true)
      termination.release()
      await eventually(() => launch.images.closed.has(worker), true)
      await finish(command)
      for (const view of views) expect(view.every((byte) => byte === PATTERN)).toBe(true)
    },
    TEST_CAP_MS,
  )

  test(
    "keeps its bytes charged until its Worker exits",
    async () => {
      const { command, worker } = await waitingThread()
      const termination = holdTermination(worker)
      const charged = () => launch.program.runtime.sharedMemory.snapshot().reservedBytes
      const running = charged()
      launch.images.signal(NEVER)
      await eventually(termination.asked, true)
      await Bun.sleep(QUIET_MS)
      expect(charged()).toBeGreaterThanOrEqual(running)
      termination.release()
      await eventually(() => charged() < running, true)
      await finish(command)
    },
    TEST_CAP_MS,
  )

  test(
    "leaves no bytes charged to its process once its Worker exited",
    async () => {
      const main = spawnThread() + awaitWord(GO) + spawnThread() + awaitWord(MAIN_READY)
      const command = await launch.start(await threaded(main, ""))
      const charged = () => launch.program.runtime.sharedMemory.snapshot().reservedBytes
      await eventually(() => launch.images.closed.size, 1)
      await Bun.sleep(QUIET_MS)
      const afterFirst = charged()
      launch.images.signal(GO)
      await eventually(() => launch.images.closed.size, 2)
      await eventually(charged, afterFirst)
      launch.images.signal(MAIN_READY)
      expect((await launch.program.settled(command)).exit).toMatchObject({ code: 0 })
    },
    TEST_CAP_MS,
  )

  test(
    "is waited for until its Worker proves the end",
    async () => {
      const { command, worker } = await waitingThread()
      let held: (() => void) | undefined
      rewrite(worker, WorkerMessageType.THREAD_ENDED, (event, receive) => {
        held = () => receive(event)
      })
      const ended = spyOn(WorkerImage.prototype, "endThread")
      try {
        launch.images.signal(NEVER)
        await eventually(() => held !== undefined, true)
        expect(launch.images.stopped.has(worker)).toBe(false)
        held!()
        await eventually(() => launch.images.stopped.has(worker), true)
        expect(ended).toHaveBeenCalledTimes(1)
      } finally {
        ended.mockRestore()
      }
      await finish(command)
    },
    TEST_CAP_MS,
  )

  test.each([
    ["never arrives", () => {}],
    [
      "names another launch",
      (event: MessageEvent, receive: (event: MessageEvent) => void) => {
        const stale = { ...event.data, launch: event.data.launch + 1 }
        receive(new MessageEvent("message", { data: stale }))
      },
    ],
  ] as const)(
    "ends with its Worker when the proof %s",
    async (_name, deliver) => {
      const { command, worker } = await waitingThread()
      rewrite(worker, WorkerMessageType.THREAD_ENDED, deliver)
      const ended = spyOn(WorkerImage.prototype, "endThread")
      try {
        launch.images.signal(NEVER)
        await eventually(() => launch.images.stopped.has(worker), true)
        expect(ended).not.toHaveBeenCalled()
      } finally {
        ended.mockRestore()
      }
      await finish(command)
    },
    TEST_CAP_MS,
  )

  test(
    "with a cleanup error ends with its Worker at once",
    async () => {
      const { command, worker } = await waitingThread()
      const errors = spyOn(console, "error").mockImplementation(() => {})
      const ended = spyOn(WorkerImage.prototype, "endThread")
      rewrite(worker, WorkerMessageType.THREAD_RETURNED, (event, receive) => {
        const data = { ...event.data, cleanupErrors: ["lane failed to close"] }
        receive(new MessageEvent("message", { data }))
      })
      rewrite(worker, WorkerMessageType.THREAD_ENDED, () => {})
      try {
        launch.images.signal(NEVER)
        await eventually(() => launch.images.stopped.has(worker), true)
        expect(ended).not.toHaveBeenCalled()
        expect(errors.mock.calls.flat().join("\n")).toContain("lane failed to close")
      } finally {
        ended.mockRestore()
        errors.mockRestore()
      }
      await finish(command)
    },
    TEST_CAP_MS,
  )

  test(
    "is stopped at once by its process's exit while the page waits for the proof",
    async () => {
      const { command, worker } = await waitingThread()
      let late: (() => void) | undefined
      rewrite(worker, WorkerMessageType.THREAD_ENDED, (event, receive) => {
        late = () => receive(event)
      })
      launch.images.signal(NEVER)
      await eventually(() => late !== undefined, true)
      const { exit } = await command.kill()
      expect(exit).toMatchObject({ kind: "signaled", code: 9 })
      late!()
      await launch.program.settled(command)
      expect(launch.images.stopped.has(worker)).toBe(true)
    },
    TEST_CAP_MS,
  )
})

describe("waiting for the proof", () => {
  const own = serviceWorkerSource(RuntimeService.Preview1, undefined)
  const embedder = "/embedder-worker.js"
  const miss = (waits: ThreadEndWaits, source: typeof own) =>
    waits.wait({ source, ended: Promise.withResolvers<boolean>() })

  test("a miss never turns the wait off for Waffle's own Worker", async () => {
    const waits = new ThreadEndWaits(1)
    expect(await miss(waits, own)).toBe(false)
    expect(waits.expects(own)).toBe(true)
  })

  test("an embedder's Worker that never sent it is not waited for until it does", async () => {
    const waits = new ThreadEndWaits(1)
    expect(waits.expects(embedder)).toBe(true)
    expect(await miss(waits, embedder)).toBe(false)
    expect(waits.expects(embedder)).toBe(false)
    waits.sent(embedder)
    expect(waits.expects(embedder)).toBe(true)
    // One slow moment later, the source is known to send it.
    expect(await miss(waits, embedder)).toBe(false)
    expect(waits.expects(embedder)).toBe(true)
  })

  test("a stop that comes first is not a miss", async () => {
    const waits = new ThreadEndWaits(TEST_CAP_MS)
    const ended = Promise.withResolvers<boolean>()
    const waiting = waits.wait({ source: embedder, ended })
    ended.resolve(false)
    expect(await waiting).toBe(false)
    expect(waits.expects(embedder)).toBe(true)
  })
})

test("every background task is joined before the thread's last port closes", async () => {
  const tasks = Array.from({ length: 3 }, () => Promise.withResolvers<void>())
  const { port1, port2 } = new MessageChannel()
  const received: unknown[] = []
  port1.onmessage = ({ data }) => received.push(data)
  let settled = false
  const settling = settleThread(
    {
      threadEntry: { tid: 2, startArg: 0, rooted: true, launch: 1 },
      processOwner: { attachments: port2 },
    },
    [undefined, ...tasks.map(({ promise }) => promise)],
  )
  void settling.then(() => (settled = true))
  for (const [index, task] of tasks.entries()) {
    await Bun.sleep(1)
    expect(settled).toBe(false)
    port2.postMessage(index)
    if (index === 1) task.reject(new Error("a failed task is joined too"))
    else task.resolve()
  }
  await settling
  port2.postMessage("after the close")
  await eventually(() => received.length, tasks.length)
  await Bun.sleep(1)
  expect(received).toEqual([0, 1, 2])
  port1.close()
})

test("an ended thread's pipe reservation and claimed releases return before its Worker exits", async () => {
  const claim = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  initializeBootstrapClaim(claim)
  const owner = pipeReservationOwner(claim)
  const calls: string[] = []
  const pipes = {
    recoverReservations: (id: number) => void calls.push(`recover ${id}`),
    acknowledgeWorkerStopped: (id: number) => void calls.push(`acknowledge ${id}`),
  }
  const start = { pid: 3, parentPid: 1, job: 1, generation: 1, executable: "/thread", at: {} }
  const image = new WorkerImage(start, new BigInt64Array(1), claim, outcomeWord(), pipes, {
    releasesLost: () => void calls.push("releases lost"),
  })
  const worker = {
    terminate: () => void calls.push("terminate"),
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
  } as unknown as Worker
  const pool = new ReadyWorkerPool()
  image.construct(
    pool,
    () => worker,
    () => ({ controlAllocated() {}, stopped() {}, failed() {} }),
    undefined,
    () => {},
  )
  enterPipeReservation(claim)
  enterClaimedReleases(claim)
  const drain = { drain: () => undefined, terminated: () => void calls.push("drained") }
  await image.endThread(drain)
  const ended = ["drained", `recover ${owner}`, "releases lost", `acknowledge ${owner}`]
  expect(calls).toEqual(ended)
  // The Worker's own stop repeats none of it.
  await image.terminate(true, undefined, () => {}, drain)
  expect(calls).toEqual(ended.concat("terminate"))
  pool.dispose()
})
