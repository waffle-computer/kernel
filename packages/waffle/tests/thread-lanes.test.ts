import { afterEach, beforeEach, expect, test } from "bun:test"
import { KernelRequestType, type KernelWorkerRequest } from "../vfs/worker/protocol.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { awaitWord, DONE, GO, MAIN_READY, set, threaded } from "./fixtures/sibling-guests.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

// A process may create threads for as long as it lives, so an ended thread must leave nothing
// behind: its filesystem lane, the pin the kernel keeps on that lane, and its charged bytes.

const THREADS = 40

let images: ThreadImageWorkers
let program: ThreadedProgram
let restore: () => void
beforeEach(() => {
  images = new ThreadImageWorkers()
  program = new ThreadedProgram()
})
afterEach(async () => {
  await program.dispose()
  restore()
})
useGlobalWorkerRestore(afterEach)

/** The lanes whose pin the kernel still has, by what the page asked of it. */
function watchKernelLanes(): ReadonlySet<number> {
  const lanes = new Set<number>()
  images.intercept = (message, send) => {
    const request = message as KernelWorkerRequest | undefined
    if (request?.type === KernelRequestType.ATTACH_LANE) lanes.add(request.laneId)
    if (request?.type === KernelRequestType.DETACH_LANE && request.releasePin !== false)
      lanes.delete(request.laneId)
    send()
  }
  return lanes
}

const clear = (word: number) => `(i32.atomic.store (i32.const ${word}) (i32.const 0))`

/** On GO, run and join `THREADS` threads one after the other, then set MAIN_READY. */
const round = `${awaitWord(GO)} ${clear(GO)}
  (local.set $i (i32.const ${THREADS}))
  (loop $next
    (drop (call $thread_spawn (i32.const 0)))
    ${awaitWord(DONE)} ${clear(DONE)}
    (br_if $next (local.tee $i (i32.sub (local.get $i) (i32.const 1)))))
  ${set(MAIN_READY)}`

test(
  "threads that ended leave no lane, pin or byte in a process that lives on",
  async () => {
    const lanes = watchKernelLanes()
    restore = images.install()
    const command = await program.start(await threaded(round + round + awaitWord(GO), ""), {
      filesystem: { storage: "memory" },
    })
    await eventually(() => images.memories.size, 1)

    const bytes = () => program.runtime.sharedMemory.snapshot().reservedBytes
    const before = lanes.size

    /** Run one more round, then take the idle Workers away, which hold what their threads mapped. */
    const runRound = async (rounds: number) => {
      images.signal(MAIN_READY, 0)
      images.signal(GO)
      await eventually(() => images.word(MAIN_READY), 1)
      expect(images.launches).toHaveLength(rounds * THREADS)
      await eventually(() => lanes.size, before)
      for (const worker of images.tids.keys()) if (!images.closed.has(worker)) worker.terminate()
      await eventually(() => images.closed.size, images.tids.size)
    }
    await runRound(1)
    const afterFirst = bytes()
    await runRound(2)
    await eventually(() => bytes() <= afterFirst, true)
    expect(images.tids.size).toBeLessThan(THREADS)
    images.signal(GO)
    expect((await program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)
