// What a thread of the old image may still do to its process after the owner accepted an exec.
import { afterEach, expect, test } from "bun:test"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { ArbiterState, readArbiter } from "../proc/directory/arbiter.js"
import { OwnerControlType } from "../proc/owner/message-types.js"
import { ProcessErrno, Signal } from "../proc/types.js"
import { workerProcessState } from "../proc/worker-client.js"
import {
  askingEnd,
  execSuccessor,
  missingThread,
  overtakenEnds,
  ranOn,
  runningSiblingExec,
  sealedGate,
  successorCode,
  successorPath,
} from "./fixtures/thread-exec.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { ThreadedProgram, type ThreadedCommand } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

useGlobalWorkerRestore(afterEach)
const program = new ThreadedProgram()
afterEach(() => program.dispose())

/** How long the old image's thread gets to end the process. The fixed order never ends it. */
const OVERTAKE_MS = 500
const naps = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))

/** Block this thread, which is the page, so it cannot stop the old image meanwhile. */
function blockUntil(ready: () => boolean, capMs: number): boolean {
  const deadline = performance.now() + capMs
  while (!ready()) {
    if (performance.now() > deadline) return false
    Atomics.wait(naps, 0, 0, 1)
  }
  return true
}

type Request = Partial<RuntimeWorkerRequest> & { readonly type?: unknown }

/**
 * Hold the page at the exec's seal until the owner accepted it, then let `sealed` run. The old
 * image's other thread keeps running guest code all that time. Returns whether it ran on.
 */
function atSeal(images: ThreadImageWorkers, sealed: () => void): () => boolean {
  let old: Request | undefined
  images.intercept = (message, send) => {
    const request = (Array.isArray(message) ? message[0] : message) as Request | undefined
    if (request?.sharedMemory) old ??= request
    send()
    if (request?.type !== OwnerControlType.EXEC_SEAL) return
    const { arbiter } = workerProcessState(old!.runtimeProcess!).signals
    const kind = () => readArbiter(arbiter!).kind
    if (!blockUntil(() => kind() !== ArbiterState.RUNNING, TEST_CAP_MS / 2))
      throw new Error("the owner never sealed the exec")
    sealed()
    blockUntil(() => kind() === ArbiterState.EXITING, OVERTAKE_MS)
  }
  return () => Atomics.load(new Int32Array(old!.sharedMemory!.buffer), ranOn / 4) !== 0
}

const successor = [{ path: successorPath, source: async () => execSuccessor() }]

for (const secondary of [false, true]) {
  const caller = secondary ? "a secondary's" : "main's"
  for (const [end, body] of Object.entries(overtakenEnds)) {
    test(
      `${caller} exec wins over a running thread that ${end}`,
      async () => {
        const images = new ThreadImageWorkers()
        const ranOnAfterRefusal = atSeal(images, () => images.signal(sealedGate))
        images.install()
        const source = runningSiblingExec(body, secondary)
        const command = await program.start(source, undefined, successor)
        const { exit } = await program.settled(command)
        expect(exit).toMatchObject({ kind: "exited", code: successorCode })
        expect(ranOnAfterRefusal()).toBe(false)
      },
      TEST_CAP_MS,
    )
  }
}

// The sibling's own exit no longer ends the process, so nothing but the runtime can.
test(
  "an exec that fails after the seal ends the process",
  async () => {
    const images = new ThreadImageWorkers()
    atSeal(images, () => {
      images.signal(sealedGate)
      images.refusedConstructions = Infinity
    })
    images.install()
    const source = runningSiblingExec(overtakenEnds["calls proc_exit"])
    const command = await program.start(source, undefined, successor)
    const { exit } = await program.settled(command)
    expect(exit).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
  },
  TEST_CAP_MS,
)

test(
  "a kill from outside wins over an accepted exec",
  async () => {
    const images = new ThreadImageWorkers()
    const started = Promise.withResolvers<ThreadedCommand>()
    const killed = Promise.withResolvers<void>()
    atSeal(images, () => {
      killed.resolve(started.promise.then((command) => command.kill(Signal.SIGKILL)))
    })
    images.install()
    const source = runningSiblingExec(overtakenEnds["calls proc_exit"])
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
