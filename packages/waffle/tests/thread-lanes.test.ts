import { afterEach, beforeEach, expect, test } from "bun:test"
import { VFS_LANE_BYTES } from "../vfs/runtime-bridge.js"
import { KernelRequestType, type KernelWorkerRequest } from "../vfs/worker/protocol.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  awaitWord,
  DONE,
  GO,
  MAIN_READY,
  PIPE,
  READY,
  set,
  spawnThread,
  threaded,
} from "./fixtures/sibling-guests.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

// A process may create threads for as long as it lives, so an ended thread must leave nothing
// behind: its filesystem lane, the pin the kernel keeps on that lane, and its charged bytes.

const THREADS = 150
/** How often the wait for `THREADS` threads must see progress. */
const STEP = 30
/** What the buffers of one Worker's threads may add up to on a page without a memory budget. */
const WORKER_BYTES = 16 * 1024 * 1024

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

/** How many bytes each Worker mapped for its threads alone: what they got and what they made. */
function mappedByWorker(): number[] {
  const uses = new Map<number, number>()
  for (const { id } of images.launches.flatMap(({ buffers }) => buffers))
    uses.set(id, (uses.get(id) ?? 0) + 1)
  const mapped = new Map(images.allocated)
  for (const { worker, buffers } of images.launches)
    for (const { id, bytes } of buffers)
      if (uses.get(id) === 1) mapped.set(worker, (mapped.get(worker) ?? 0) + bytes)
  return Array.from(mapped.values())
}

const clear = (word: number) => `(i32.atomic.store (i32.const ${word}) (i32.const 0))`

/** On GO, create and join `count` threads one after the other, then wait for MAIN_READY. */
const creating = (count: number) => `${awaitWord(GO)}
  (local.set $i (i32.const ${count}))
  (loop $next
    (drop (call $thread_spawn (i32.const 0)))
    ${awaitWord(DONE)} ${clear(DONE)}
    (br_if $next (local.tee $i (i32.sub (local.get $i) (i32.const 1)))))
  ${set(READY)} ${awaitWord(MAIN_READY)}`

test(
  "threads that ended leave no lane, pin or byte in a process that lives on",
  async () => {
    const lanes = watchKernelLanes()
    restore = images.install()
    const command = await program.start(await threaded(creating(THREADS), ""), {
      filesystem: { storage: "memory" },
    })
    await eventually(() => images.memories.size, 1)
    const bytes = () => {
      const snapshot = program.runtime.sharedMemory.snapshot()
      let idlePoolBytes = 0
      for (const holder of snapshot.holders) {
        if (holder.state === "idle") idlePoolBytes += holder.declaredBytes
      }
      // Without what earlier runtimes left or bounded idle slab pools retain for reuse.
      return snapshot.reservedBytes - snapshot.awaitingReleaseBytes - idlePoolBytes
    }
    const lanesBefore = lanes.size
    const bytesBefore = bytes()

    images.signal(GO)
    for (let started = STEP; started <= THREADS; started += STEP)
      await eventually(() => images.launches.length >= started, true)
    await eventually(() => images.word(READY), 1)
    expect(images.launches).toHaveLength(THREADS)
    expect(images.tids.size).toBeLessThan(THREADS)
    // Each Worker stopped before its threads' buffers passed the limit.
    expect(Math.max(...mappedByWorker())).toBeLessThanOrEqual(WORKER_BYTES)
    await eventually(() => lanes.size, lanesBefore)
    // An idle Worker keeps what its threads mapped charged until it exits.
    for (const worker of images.tids.keys()) worker.terminate()
    await eventually(() => images.closed.size, images.tids.size)
    // Only words of a few bytes wait for a collection: they add up to less than one lane.
    await eventually(() => bytes() < bytesBefore + VFS_LANE_BYTES, true)

    images.signal(MAIN_READY)
    expect((await program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  2 * TEST_CAP_MS,
)

const FEW_THREADS = 6

test(
  "a garbage collection returns no byte that a living Worker's ended threads left mapped",
  async () => {
    restore = images.install()
    // DONE precedes the Worker's return to the pool. On one CPU a second Worker could
    // lose the only idle place and release its bytes during collection.
    const launch = awaitWord(GO) + clear(GO) + spawnThread()
    const main = launch.repeat(FEW_THREADS) + awaitWord(MAIN_READY)
    const command = await program.start(await threaded(main, ""), {
      filesystem: { storage: "memory" },
    })
    await eventually(() => images.memories.size, 1)
    const service = await program.runtime.processes()
    const charged = () => program.runtime.sharedMemory.snapshot().reservedBytes
    await collect()
    const before = charged()
    for (let index = 0; index < FEW_THREADS; index++) {
      images.signal(GO)
      await eventually(() => images.launches.length, index + 1)
      const { worker } = images.launches[index]!
      await eventually(() => service.isIdleWorker(worker), true)
    }
    expect(images.launches).toHaveLength(FEW_THREADS)
    expect(images.tids.size).toBe(1)
    await collect()
    expect(images.closed.size).toBe(0)
    const mapped = mappedByWorker().reduce((sum, bytes) => sum + bytes, 0)
    expect(charged() - before).toBeGreaterThanOrEqual(mapped)
    images.signal(MAIN_READY)
    expect((await program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)

/** Let the page drop every buffer it no longer refers to, and the ledger hear of it. */
async function collect() {
  for (let round = 0; round < 20; round++) {
    Bun.gc(true)
    await Bun.sleep(5)
  }
}

const PIPING_THREADS = 12
const PIPES = 10
/**
 * Make `PIPES` pipes, whose rings the thread's own Worker allocates. They stay open: a closed
 * pipe's ring may serve a later one, and then the threads would not all need the same.
 */
const piping = `(local.set $i (i32.const ${PIPES}))
  (loop $next
    (drop (call $pipe (i32.const ${PIPE})))
    (br_if $next (local.tee $i (i32.sub (local.get $i) (i32.const 1)))))`

test(
  "a Worker stops before the buffers its threads allocated pass the limit",
  async () => {
    restore = images.install()
    const command = await program.start(await threaded(creating(PIPING_THREADS), piping), {
      filesystem: { storage: "memory" },
    })
    await eventually(() => images.memories.size, 1)
    images.signal(GO)
    await eventually(() => images.word(READY), 1)
    expect(images.launches).toHaveLength(PIPING_THREADS)
    const allocated = Array.from(images.allocated.values()).reduce((sum, bytes) => sum + bytes, 0)
    expect(allocated).toBeGreaterThan(WORKER_BYTES)
    expect(images.tids.size).toBeLessThan(PIPING_THREADS)
    expect(Math.max(...mappedByWorker())).toBeLessThanOrEqual(WORKER_BYTES)
    images.signal(MAIN_READY)
    expect((await program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)
