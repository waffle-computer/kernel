import { afterEach, beforeEach, expect, test } from "bun:test"
import { VFS_LANE_BYTES } from "../vfs/runtime-bridge.js"
import { KernelRequestType, type KernelWorkerRequest } from "../vfs/worker/protocol.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { awaitWord, DONE, GO, MAIN_READY, READY, set, threaded } from "./fixtures/sibling-guests.js"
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
/** Lanes that may still wait for collection, such as the last thread's. */
const UNCOLLECTED_LANES = 4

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

/** The shared buffers `value` reaches, as a message would carry them. */
function sharedBuffers(value: unknown, found = new Set<SharedArrayBuffer>()) {
  if (value instanceof SharedArrayBuffer) return found.add(value)
  if (ArrayBuffer.isView(value)) return sharedBuffers(value.buffer, found)
  if (typeof value !== "object" || value === null) return found
  for (const part of Object.values(value)) sharedBuffers(part, found)
  return found
}

/** How many bytes each Worker mapped for its threads alone, by the start messages it got. */
function mappedByWorker(): number[] {
  const starts = images.launches.map(({ worker, request }) => ({
    worker,
    buffers: sharedBuffers(request),
  }))
  const uses = new Map<SharedArrayBuffer, number>()
  for (const buffer of starts.flatMap(({ buffers }) => Array.from(buffers)))
    uses.set(buffer, (uses.get(buffer) ?? 0) + 1)
  const mapped = new Map<Worker, number>()
  for (const { worker, buffers } of starts)
    for (const buffer of buffers)
      if (uses.get(buffer) === 1)
        mapped.set(worker, (mapped.get(worker) ?? 0) + buffer.maxByteLength)
  return Array.from(mapped.values())
}

const clear = (word: number) => `(i32.atomic.store (i32.const ${word}) (i32.const 0))`

/** On GO, create and join `THREADS` threads one after the other, then wait for MAIN_READY. */
const main = `${awaitWord(GO)}
  (local.set $i (i32.const ${THREADS}))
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
    const command = await program.start(await threaded(main, ""), {
      filesystem: { storage: "memory" },
    })
    await eventually(() => images.memories.size, 1)
    const bytes = () => {
      Bun.gc(true) // A lane's bytes return once its buffer is collected.
      const { reservedBytes, awaitingReleaseBytes } = program.runtime.sharedMemory.snapshot()
      return reservedBytes - awaitingReleaseBytes // Without what earlier runtimes left.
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
    images.launches.length = 0 // The recorded start requests would keep the lanes alive.
    await eventually(() => lanes.size, lanesBefore)
    // An idle Worker keeps what its threads mapped charged until it exits.
    for (const worker of images.tids.keys()) worker.terminate()
    await eventually(() => images.closed.size, images.tids.size)
    const allowed = bytesBefore + UNCOLLECTED_LANES * VFS_LANE_BYTES
    await eventually(() => bytes() <= allowed, true)

    images.signal(MAIN_READY)
    expect((await program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  2 * TEST_CAP_MS,
)
