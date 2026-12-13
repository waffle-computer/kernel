import { afterEach, expect, test } from "bun:test"
import { MAX_RUNTIME_THREADS } from "../browser/process-broker/threads/images.js"
import { ThreadWorkerPool } from "../browser/process-broker/threads/worker-pool.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { THREAD_PRELOAD } from "../browser/worker/preload.js"
import { MAX_PROCESS_THREADS } from "../proc/directory/admission.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { call, guestModule, i32, wait32 } from "./threads-guest-module.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"
import { until } from "./threads-runtime-regression-controls.js"
import { spawnImport } from "./threads-runtime-regression-modules.js"

useGlobalWorkerRestore(afterEach)

const FIRST = 0
const SECOND = 4
const FINISH = 12
const HOLD = 16
const DROP = 0x1a
const spawn = i32(0).concat(call(0), [DROP])

const sequentialSource = guestModule({
  imports: [spawnImport],
  initial: wait32(FIRST).concat(spawn, wait32(SECOND), spawn, wait32(FINISH)),
})

const concurrentFullSource = guestModule({
  imports: [spawnImport],
  initial: wait32(FIRST).concat(
    ...Array.from({ length: MAX_PROCESS_THREADS }, () => spawn),
    wait32(FINISH),
  ),
  secondary: wait32(HOLD),
})

async function withThreadProgram(
  program: Uint8Array,
  run: (
    images: ThreadImageWorkers,
    runtime: ReturnType<typeof createThreadRuntime>,
  ) => Promise<void>,
  expectedErrors: readonly string[] = [],
) {
  const images = new ThreadImageWorkers()
  const restore = images.install()
  const errors: string[] = []
  const runtime = createThreadRuntime(true, errors)
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "spare",
        programs: [{ path: "/bin/spare", source: async () => program }],
      }),
    ])
    await run(images, runtime)
    expect<readonly string[]>(errors).toEqual(expectedErrors)
  } finally {
    await runtime.dispose().finally(restore)
  }
}

test(
  "only a secondary image takes the spare and the last process exit stops its replacement",
  async () => {
    await withThreadProgram(sequentialSource, async (images, runtime) => {
      const command = runtime.spawn("/bin/spare")
      void command.result.catch(() => {})
      await until(() => images.images.size === 1)
      expect(images.preloads.size).toBe(0)
      images.signal(FIRST)
      await until(() => images.retired(2))
      expect(images.preloads.size).toBe(1)
      const spare = Array.from(images.preloads.keys())[0]!
      expect(images.preloads.get(spare)).toEqual({ type: THREAD_PRELOAD })
      expect(images.images.has(spare)).toBe(false)
      images.signal(SECOND)
      await until(() => images.retired(3))
      expect(images.tids.get(spare)).toBe(3)
      const replacements = Array.from(images.preloads.keys()).filter((w) => !images.images.has(w))
      expect(replacements.length).toBeGreaterThanOrEqual(1)
      images.signal(FINISH)
      expect((await command.result).exit?.code).toBe(0)
      for (const unused of replacements) expect(images.closed.has(unused)).toBe(true)
    })
  },
  SUBPROCESS_TEST_MS,
)

test(
  "reaching the per-process thread limit creates no unusable idle spare",
  async () => {
    await withThreadProgram(concurrentFullSource, async (images, runtime) => {
      const command = runtime.spawn("/bin/spare")
      void command.result.catch(() => {})
      await until(() => images.images.size === 1)
      images.signal(FIRST)
      await until(() => images.started.size === MAX_PROCESS_THREADS)
      const unused = Array.from(images.preloads.keys()).filter((w) => !images.images.has(w))
      expect(unused).toEqual([])
      expect(images.preloads.size).toBe(MAX_PROCESS_THREADS - 1)
      images.signal(HOLD)
      images.signal(FINISH)
      expect((await command.result).exit?.code).toBe(0)
    })
  },
  SUBPROCESS_TEST_MS,
)

test(
  "disposal joins the unused spare without giving it a guest alias",
  async () => {
    await withThreadProgram(sequentialSource, async (images, runtime) => {
      const command = runtime.spawn("/bin/spare")
      void command.result.catch(() => {})
      await until(() => images.images.size === 1)
      images.signal(FIRST)
      await until(() => images.retired(2))
      const spare = Array.from(images.preloads.keys())[0]!
      expect(spare).toBeDefined()
      expect(images.images.has(spare)).toBe(false)
      const service = await runtime.processes()
      expect(service.isIdleWorker(spare)).toBe(true)
      expect(images.stopped.has(spare)).toBe(false)
      await runtime.dispose()
      expect(images.closed.has(spare)).toBe(true)
      expect(images.images.size).toBe(2)
    })
  },
  SUBPROCESS_TEST_MS,
)

test(
  "a refused guest post retires the taken spare without creating a replacement",
  async () => {
    await withThreadProgram(
      sequentialSource,
      async (images, runtime) => {
        const command = runtime.spawn("/bin/spare")
        void command.result.catch(() => {})
        await until(() => images.images.size === 1)
        images.signal(FIRST)
        await until(() => images.retired(2))
        const spare = Array.from(images.preloads.keys())[0]!
        images.refusedThreadPosts = 1
        images.signal(SECOND)
        await until(() => images.stopped.has(spare))
        images.signal(FINISH)
        expect((await command.result).exit?.code).toBe(0)
        expect(images.closed.has(spare)).toBe(true)
        expect(images.images.has(spare)).toBe(false)
        expect(images.preloads.size).toBe(1)
      },
      ["Error: Worker post refused"],
    )
  },
  SUBPROCESS_TEST_MS,
)

const entry = new URL("../browser/preview1-worker.ts", import.meta.url)

test(
  "Worker capacity goes to demand before a shared spare, with one retry",
  async () => {
    const workers = new ReadyWorkerPool()
    const errors: unknown[] = []
    const pool = new ThreadWorkerPool((error) => errors.push(error), { running: 0 })
    workers.threads = pool
    const leaveFirst = pool.join(() => true)
    const leaveLast = pool.join(() => true)
    const images = new ThreadImageWorkers()
    const restore = images.install()
    try {
      pool.fill(entry)
      pool.fill(entry)
      await leaveFirst()
      expect(images.created).toHaveLength(1)
      const spare = images.created[0]!
      expect(workers.isIdle(spare)).toBe(true)
      let calls = 0
      const failure = new DOMException("Worker limit", "QuotaExceededError")
      const factory = (): Worker => {
        calls++
        throw failure
      }
      expect(() => workers.take(factory)).toThrow(failure)
      expect(calls).toBe(2)
      expect(workers.isIdle(spare)).toBe(false)
      await leaveLast()
      expect(images.closed.has(spare)).toBe(true)
      expect(errors).toEqual([])
    } finally {
      workers.dispose()
      await pool.settled().finally(restore)
    }
  },
  SUBPROCESS_TEST_MS,
)

test("fill respects both per-process room and runtime thread cap", async () => {
  const imagesState = { running: 1 }
  let room = false
  const pool = new ThreadWorkerPool((error) => {
    throw error
  }, imagesState)
  const leave = pool.join(() => room)
  let attempts = 0
  const source = (): Worker => {
    attempts++
    throw new Error("Worker construction refused")
  }
  try {
    pool.fill(source)
    expect(attempts).toBe(0)
    room = true
    imagesState.running = MAX_RUNTIME_THREADS
    pool.fill(source)
    expect(attempts).toBe(0)
    imagesState.running = MAX_RUNTIME_THREADS - 1
    pool.fill(source)
    expect(attempts).toBe(1)
  } finally {
    await leave()
    pool.dispose()
    await pool.settled()
  }
})
