// What a thread of the old image may still do to its process after the owner accepted an exec.
import { afterEach, expect, test } from "bun:test"
import type { RuntimeWorkerMessage, RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { IMAGE_INACTIVE, ParkLaneWord } from "../core/control/park-lane.js"
import { ArbiterState, readArbiter } from "../proc/directory/arbiter.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { ProcessErrno, Signal } from "../proc/types.js"
import { workerProcessState } from "../proc/worker-client.js"
import {
  askingEnd,
  attempted,
  execSuccessor,
  mainRefusedEnds,
  missingThread,
  overtakenEnds,
  ranOn,
  refusedEnds,
  runningSiblingExec,
  sealedGate,
  spinningEnd,
  successorCode,
  successorPath,
  type SiblingEnd,
} from "./fixtures/thread-exec.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { ThreadedProgram, type ThreadedCommand } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

useGlobalWorkerRestore(afterEach)
const program = new ThreadedProgram()
afterEach(() => program.dispose())

const END_CAP_MS = TEST_CAP_MS / 2
const naps = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))

/** Block this thread, which is the page, so it cannot stop the old image meanwhile. */
function blockUntil(ready: () => boolean, what: string): void {
  const deadline = performance.now() + END_CAP_MS
  while (!ready()) {
    if (performance.now() > deadline) throw new Error(`never happened: ${what}`)
    Atomics.wait(naps, 0, 0, 1)
  }
}

/**
 * Hold the page at the exec's seal until the owner accepted it, then call `sealed`. The old image's
 * other thread keeps running guest code all that time.
 */
function atSeal(images: ThreadImageWorkers, sealed: () => void): void {
  let old: Partial<RuntimeWorkerRequest> | undefined
  images.intercept = (message, send) => {
    const request = (Array.isArray(message) ? message[0] : message) as
      | (Partial<RuntimeWorkerRequest> & { readonly type?: unknown })
      | undefined
    if (request?.sharedMemory) old ??= request
    send()
    if (request?.type !== OwnerControlType.EXEC_SEAL) return
    const { arbiter } = workerProcessState(old!.runtimeProcess!).signals
    blockUntil(() => readArbiter(arbiter!).kind !== ArbiterState.RUNNING, "the exec's seal")
    sealed()
  }
}

/** The Worker of the old image's main or secondary thread. */
function imageWorker(images: ThreadImageWorkers, secondary: boolean): Worker {
  return Array.from(images.images).find((worker) => images.tids.has(worker) === secondary)!
}

/** Whether the old image's `secondary` or main thread did its last step and left its guest. */
function hasEnded(images: ThreadImageWorkers, secondary: boolean): boolean {
  if (images.word(attempted) === 0) return false
  const lane = new Int32Array(images.parkLanes.get(imageWorker(images, secondary))!)
  return Atomics.load(lane, ParkLaneWord.ACTIVITY) === IMAGE_INACTIVE
}

/** Let the old image's `secondary` or main thread end by itself while the page is blocked. */
function letEnd(images: ThreadImageWorkers, secondary: boolean): void {
  images.signal(sealedGate)
  blockUntil(() => hasEnded(images, secondary), "the old thread leaving its guest")
}

/**
 * Keep the owner's acceptance of the exec from the page until `sealed` settles. By then the owner
 * refuses the old image: it closed admission and fenced the signals before it answered.
 */
function atAcceptance(images: ThreadImageWorkers, sealed: () => Promise<void>): void {
  images.hold = (data) => {
    const reply = data as { readonly type?: unknown; readonly ok?: boolean } | undefined
    return reply?.type === OwnerPageType.EXEC_SEALED && reply.ok ? sealed() : undefined
  }
}

const successor = [{ path: successorPath, source: async () => execSuccessor() }]

async function replace(images: ThreadImageWorkers, end: SiblingEnd, secondary: boolean) {
  images.install()
  const source = runningSiblingExec(end, secondary)
  const command = await program.start(source, undefined, successor)
  return (await program.settled(command)).exit
}

/** The other thread is refused a request because of the exec, and only it ends. */
async function refusedEnd(sibling: SiblingEnd, secondary: boolean) {
  const images = new ThreadImageWorkers()
  let continued: number | undefined
  atAcceptance(images, async () => {
    images.signal(sealedGate)
    await eventually(() => hasEnded(images, !secondary), true)
    continued = images.word(ranOn)
  })
  const exit = await replace(images, sibling, secondary)
  expect(exit).toMatchObject({ kind: "exited", code: successorCode })
  expect(continued).toBe(0)
}

const directions = [
  { caller: "main's", secondary: false, refused: refusedEnds },
  { caller: "a secondary's", secondary: true, refused: { ...refusedEnds, ...mainRefusedEnds } },
]
for (const { caller, secondary, refused } of directions) {
  for (const [end, sibling] of Object.entries(refused))
    test(
      `${caller} exec wins over a running thread that ${end}`,
      () => refusedEnd(sibling, secondary),
      TEST_CAP_MS,
    )

  for (const [end, sibling] of Object.entries(overtakenEnds)) {
    test(
      `${caller} exec wins over a running thread that ${end}`,
      async () => {
        const images = new ThreadImageWorkers()
        atSeal(images, () => letEnd(images, !secondary))
        const exit = await replace(images, sibling, secondary)
        expect(exit).toMatchObject({ kind: "exited", code: successorCode })
      },
      TEST_CAP_MS,
    )
  }

  const crash = (worker: Worker) =>
    worker.onerror!({ preventDefault() {}, message: "worker failed" } as ErrorEvent)

  test(
    `${caller} exec wins over the other thread's Worker failing right after the seal`,
    async () => {
      const images = new ThreadImageWorkers()
      atSeal(images, () => crash(imageWorker(images, !secondary)))
      const exit = await replace(images, spinningEnd, secondary)
      expect(exit).toMatchObject({ kind: "exited", code: successorCode })
      expect(images.stopped.has(imageWorker(images, !secondary))).toBe(true)
    },
    TEST_CAP_MS,
  )

  test(
    `${caller} exec wins over the other thread's Worker failing as it is stopped`,
    async () => {
      const images = new ThreadImageWorkers()
      let crashed = false
      atSeal(images, () => {
        const worker = imageWorker(images, !secondary)
        const terminate = worker.terminate.bind(worker)
        worker.terminate = () => {
          crash(worker)
          crashed = true
          terminate()
        }
      })
      const exit = await replace(images, spinningEnd, secondary)
      expect(crashed).toBe(true)
      expect(exit).toMatchObject({ kind: "exited", code: successorCode })
    },
    TEST_CAP_MS,
  )

  test(
    `${caller} exec ends the process when its own Worker fails after the seal`,
    async () => {
      const images = new ThreadImageWorkers()
      atSeal(images, () => crash(imageWorker(images, secondary)))
      const exit = await replace(images, spinningEnd, secondary)
      expect(exit).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
    },
    TEST_CAP_MS,
  )

  test(
    `${caller} exec ends the process when the other thread cannot release its resources`,
    async () => {
      const images = new ThreadImageWorkers()
      atSeal(images, () => {
        const data: RuntimeWorkerMessage = {
          type: WorkerMessageType.CLEANUP_ERROR,
          replaced: true,
          code: 126,
          message: "release failed",
          cleanupErrors: ["release failed"],
          sleep: "atomics",
        }
        const worker = imageWorker(images, !secondary)
        worker.onmessage!({ data } as MessageEvent)
      })
      const exit = await replace(images, spinningEnd, secondary)
      expect(exit).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
    },
    TEST_CAP_MS,
  )
}

// The sibling's own exit no longer ends the process, so nothing but the runtime can.
test(
  "an exec that fails after the seal ends the process",
  async () => {
    const images = new ThreadImageWorkers()
    atSeal(images, () => {
      letEnd(images, true)
      images.refusedConstructions = Infinity
    })
    const exit = await replace(images, overtakenEnds["calls proc_exit"]!, false)
    expect(exit).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
  },
  TEST_CAP_MS,
)

test(
  "a kill from outside wins over an accepted exec",
  async () => {
    const images = new ThreadImageWorkers()
    const started = Promise.withResolvers<ThreadedCommand>()
    const killed = Promise.withResolvers<unknown>()
    atSeal(images, () => {
      killed.resolve(started.promise.then((command) => command.kill()))
    })
    images.install()
    const source = runningSiblingExec(spinningEnd)
    const command = await program.start(source, undefined, successor)
    started.resolve(command)
    await killed.promise
    const { exit } = await program.settled(command)
    expect(exit).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
  },
  TEST_CAP_MS,
)

test(
  "an exec wins over a thread that keeps asking its owner",
  async () => {
    for (let run = 0; run < 10; run++) {
      const command = await program.start(runningSiblingExec(askingEnd), undefined, successor)
      const { exit } = await program.settled(command)
      expect(exit).toMatchObject({ kind: "exited", code: successorCode })
      await program.dispose()
    }
  },
  TEST_CAP_MS,
)

test(
  "a program still sees ESRCH for a thread that does not exist",
  async () => {
    const command = await program.start(missingThread())
    const { exit } = await program.settled(command)
    expect(exit).toMatchObject({ kind: "exited", code: ProcessErrno.SRCH })
  },
  TEST_CAP_MS,
)
