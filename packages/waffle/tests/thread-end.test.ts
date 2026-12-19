import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { PipeReturns } from "../browser/process-broker/pipes/returns.js"
import { WorkerImage } from "../browser/process-broker/worker-image.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import type { RuntimeWorkerMessage } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { settleThread } from "../browser/worker/thread-end.js"
import {
  enterClaimedReleases,
  enterPipeReservation,
  initializeBootstrapClaim,
  pipeReservationOwner,
} from "../core/control/bootstrap-claim.js"
import { SharedGuestBackings } from "../memory/shared-guest-backings.js"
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
function threadBuffers() {
  const { copyControl, filesystem, parkLane, processOwner, socketLane } = launch.sibling!
  const buffers = {
    parkLane,
    copyControl,
    filesystem: filesystem.sab,
    ownerLane: processOwner?.lane,
    ownerBody: processOwner?.body,
    socketLane: socketLane?.lane,
  }
  return Object.entries(buffers).flatMap(([name, buffer]) =>
    buffer ? [{ name, bytes: new Uint8Array(buffer) }] : [],
  )
}

/** Where each buffer no longer holds the pattern. */
function written(buffers: ReturnType<typeof threadBuffers>): string[] {
  return buffers.flatMap(({ name, bytes }) => {
    const at = bytes.findIndex((byte) => byte !== PATTERN)
    return at < 0 ? [] : [`${name} at ${at}`]
  })
}

describe("a thread that returned", () => {
  test(
    "never writes to its buffers again, though its Worker lives on",
    async () => {
      const { command, worker } = await waitingThread()
      const service = await launch.program.runtime.processes()
      launch.images.signal(NEVER)
      await eventually(() => service.isIdleWorker(worker), true)
      const buffers = threadBuffers()
      expect(buffers.length).toBeGreaterThanOrEqual(5)
      for (const { bytes } of buffers) bytes.fill(PATTERN)
      await Bun.sleep(QUIET_MS)
      expect(launch.images.closed.has(worker)).toBe(false)
      expect(written(buffers)).toEqual([])
      await finish(command)
      expect(written(buffers)).toEqual([])
    },
    TEST_CAP_MS,
  )

  test(
    "no longer holds a closed pipe's buffer, though its Worker still runs",
    async () => {
      const stopped = spyOn(PipeReturns.prototype, "imageStopped")
      try {
        const { command, worker } = await waitingThread()
        const termination = holdTermination(worker)
        expect(stopped).not.toHaveBeenCalled()
        launch.images.signal(NEVER)
        await eventually(termination.asked, true)
        expect(stopped).toHaveBeenCalledTimes(1)
        expect(launch.images.closed.has(worker)).toBe(false)
        termination.release()
        await finish(command)
      } finally {
        stopped.mockRestore()
      }
    },
    TEST_CAP_MS,
  )

  test(
    "keeps its bytes charged until its Worker exits",
    async () => {
      const { command, worker } = await waitingThread()
      const service = await launch.program.runtime.processes()
      const termination = holdTermination(worker)
      const charged = () => {
        const { reservedBytes, awaitingReleaseBytes } =
          launch.program.runtime.sharedMemory.snapshot()
        return reservedBytes - awaitingReleaseBytes // Without what earlier runtimes left.
      }
      const running = charged()
      launch.images.signal(NEVER)
      await eventually(() => service.isIdleWorker(worker), true)
      await Bun.sleep(QUIET_MS)
      expect(charged()).toBeGreaterThanOrEqual(running)
      launch.images.signal(GO)
      await eventually(termination.asked, true)
      termination.release()
      expect((await launch.program.settled(command)).exit).toMatchObject({ code: 0 })
      await eventually(() => charged() < running, true)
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
        expect(ended).not.toHaveBeenCalled()
        held!()
        await eventually(() => ended.mock.calls.length, 1)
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
    "is waited for again after another thread's proof never arrived",
    async () => {
      const main = spawnThread() + awaitWord(GO) + spawnThread() + awaitWord(MAIN_READY)
      const command = await launch.start(await threaded(main, awaitWord(NEVER)))
      await eventually(() => launch.waitOf(launch.sibling!)?.address, NEVER)
      const [worker] = launch.images.tids.keys()
      rewrite(worker!, WorkerMessageType.THREAD_ENDED, () => {})
      const ended = spyOn(WorkerImage.prototype, "endThread")
      try {
        launch.images.signal(NEVER)
        await eventually(() => launch.images.stopped.has(worker!), true)
        expect(ended).not.toHaveBeenCalled()
        launch.images.signal(GO)
        await eventually(() => ended.mock.calls.length, 1)
      } finally {
        ended.mockRestore()
      }
      launch.images.signal(MAIN_READY)
      expect((await launch.program.settled(command)).exit).toMatchObject({ code: 0 })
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

test(
  "a refused thread whose cleanup fails leaves no Worker for its process to stop",
  async () => {
    const guest = await threaded(awaitWord(GO) + spawnThread() + spawnThread(), "")
    const command = launch.start(guest)
    await eventually(() => launch.images.memories.size, 1)
    const errors = spyOn(console, "error").mockImplementation(() => {})
    const backings = SharedGuestBackings.prototype as unknown as {
      abortSharedGuestAlias(alias: object): void
    }
    const real = backings.abortSharedGuestAlias
    const abort = spyOn(backings, "abortSharedGuestAlias").mockImplementationOnce(function (
      this: unknown,
      alias,
    ) {
      real.call(this, alias)
      throw new Error("the cleanup failed")
    })
    launch.images.refusedConstructions = 1
    try {
      launch.images.signal(GO)
      const { exit } = await launch.program.settled(await command)
      expect(exit).toMatchObject({ kind: "exited", code: 0 })
      expect(abort).toHaveBeenCalled()
    } finally {
      abort.mockRestore()
      errors.mockRestore()
    }
  },
  TEST_CAP_MS,
)

test("every background task is joined, a failed one too", async () => {
  const tasks = Array.from({ length: 3 }, () => Promise.withResolvers<void>())
  let settled = false
  const settling = settleThread({ threadEntry: { tid: 2, startArg: 0, rooted: true, launch: 1 } }, [
    undefined,
    ...tasks.map(({ promise }) => promise),
  ])
  void settling.then(() => (settled = true))
  for (const [index, task] of tasks.entries()) {
    await Bun.sleep(1)
    expect(settled).toBe(false)
    if (index === 1) task.reject(new Error("a background task failed"))
    else task.resolve()
  }
  await settling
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
  const drain = {
    pending: () => true,
    drain: () => void calls.push("drain"),
    terminated: () => void calls.push("written off"),
  }
  image.endThread()
  const ended = [`recover ${owner}`, "releases lost", `acknowledge ${owner}`]
  expect(calls).toEqual(ended)
  // The Worker's own stop repeats none of it. Only then are the thread's missing messages lost.
  await image.terminate(true, undefined, () => {}, drain)
  expect(calls).toEqual(ended.concat("drain", "terminate", "written off"))
  pool.dispose()
})
