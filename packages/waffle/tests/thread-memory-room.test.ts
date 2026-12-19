import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { bytes, declareSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger, type RuntimeReservations } from "../memory/reservations.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { awaitWord, DONE, GO, MAIN_READY, READY, set, threaded } from "./fixtures/sibling-guests.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

// On a page with little memory left, the buffers of ended threads must make room for the next ones
// as soon as their Worker is gone, not once the page happens to collect them.

const THREADS = 20
const BUDGET = 400 * 1024 * 1024
/** Room for the buffers of three threads, of about 260 KiB each. */
const FREE = 1024 * 1024
/** Counts the threads main could not create. */
const REFUSED = 92

/** As libc does, a thread announces its exit before it wakes the one that joins it. */
const imports = `(import "runtime_proc" "thread_exit" (func $thread_exit (result i32)))`
const thread = "(drop (call $thread_exit))"
const clear = (word: number) => `(i32.atomic.store (i32.const ${word}) (i32.const 0))`
const main = `${awaitWord(GO)}
  (local.set $i (i32.const ${THREADS}))
  (loop $next
    (if (i32.lt_s (call $thread_spawn (i32.const 0)) (i32.const 0))
      (then (drop (i32.atomic.rmw.add (i32.const ${REFUSED}) (i32.const 1))))
      (else ${awaitWord(DONE)} ${clear(DONE)}))
    (br_if $next (local.tee $i (i32.sub (local.get $i) (i32.const 1)))))
  ${set(READY)} ${awaitWord(MAIN_READY)}`

let program: ThreadedProgram
beforeEach(() => {
  program = new ThreadedProgram()
})
afterEach(() => program.dispose())
useGlobalWorkerRestore(afterEach)

test(
  "threads created one after the other all start in the room of three",
  async () => {
    const images = new ThreadImageWorkers()
    const restore = images.install()
    const opened = spyOn(SharedMemoryLedger.prototype, "openRuntime")
    try {
      const counts = { fixedBuffer: true, sharedMemory: true, privateMemory: true }
      const command = await program.start(await threaded(main, thread, imports), {
        filesystem: { storage: "memory" },
        sharedMemory: declareSharedMemoryPlatform({
          kind: "bounded",
          budgetBytes: bytes(BUDGET),
          counts,
        }),
      })
      await eventually(() => images.memories.size, 1)
      const { availableBytes } = program.runtime.sharedMemory.snapshot()
      const length = bytes(availableBytes! - FREE)
      const reservations = opened.mock.results[0]!.value as RuntimeReservations
      const held = reservations.buffer("control", { kind: "fixed-buffer", length })
      images.signal(GO)
      await eventually(() => images.word(READY), 1)
      expect(images.word(REFUSED)).toBe(0)
      expect(images.launches).toHaveLength(THREADS)
      reservations.release("control", held)
      images.signal(MAIN_READY)
      expect((await program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
    } finally {
      opened.mockRestore()
      restore()
    }
  },
  TEST_CAP_MS,
)
