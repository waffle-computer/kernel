import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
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
  checkErrors: (errors: readonly string[]) => void = (errors) => expect(errors).toEqual([]),
  preview1?: URL,
) {
  const images = new ThreadImageWorkers()
  const restore = images.install()
  const errors: string[] = []
  const runtime = createThreadRuntime(true, errors, undefined, preview1)
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "spare",
        programs: [{ path: "/bin/spare", source: async () => program }],
      }),
    ])
    await run(images, runtime)
    checkErrors(errors)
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
      (errors) => expect(errors).toEqual(["Error: Worker post refused"]),
    )
  },
  SUBPROCESS_TEST_MS,
)

test(
  "a speculative preload module failure after claim refuses only the new thread and keeps main alive",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "waffle-preload-fetch-fail-"))
    try {
      const realEntry = await Bun.file(
        new URL("../browser/preview1-worker.ts", import.meta.url),
      ).text()
      const realPreload = await Bun.file(
        new URL("../browser/worker/preload.ts", import.meta.url),
      ).text()
      const realWorkerHref = new URL("../browser/worker.ts", import.meta.url).href
      await mkdir(join(directory, "worker"))
      await writeFile(join(directory, "worker/preload.ts"), realPreload)
      await writeFile(join(directory, "preview1-worker.ts"), realEntry)
      await writeFile(
        join(directory, "worker.ts"),
        [
          `import { bootstrapObservedPreview1, bootstrapPreview1 as realBootstrap, preloadThread as realPreload } from ${JSON.stringify(realWorkerHref)}`,
          `export { bootstrapObservedPreview1 }`,
          `let failFetch`,
          `export function preloadThread(lifetime) {`,
          `  return realPreload(lifetime, () => {`,
          `    const client = new Promise((_, reject) => { failFetch = () => reject(new Error("speculative module fetch failed")) })`,
          `    const host = Promise.resolve([])`,
          `    client.catch(() => {})`,
          `    return { client, host }`,
          `  })`,
          `}`,
          `export function bootstrapPreview1(request) {`,
          `  failFetch?.()`,
          `  return realBootstrap(request)`,
          `}`,
        ].join("\n"),
      )
      const entryUrl = pathToFileURL(join(directory, "preview1-worker.ts"))
      await withThreadProgram(
        sequentialSource,
        async (images, runtime) => {
          const command = runtime.spawn("/bin/spare")
          void command.result.catch(() => {})
          await until(() => images.images.size === 1)
          images.signal(FIRST)
          await until(() => images.retired(2))
          const spare = Array.from(images.preloads.keys())[0]!
          images.signal(SECOND)
          await until(() => images.retired(3))
          expect(images.tids.get(spare)).toBe(3)
          expect(images.started.has(3)).toBe(false)
          images.signal(FINISH)
          expect((await command.result).exit?.code).toBe(0)
        },
        (errors) => {
          expect(errors).toHaveLength(1)
          expect(errors[0]).toContain("Error: thread 3: Error: speculative module fetch failed")
        },
        entryUrl,
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  SUBPROCESS_TEST_MS,
)

const entry = new URL("../browser/preview1-worker.ts", import.meta.url)

test(
  "Worker capacity goes to demand before a shared spare, recovering on retry",
  async () => {
    const workers = new ReadyWorkerPool()
    const errors: unknown[] = []
    const pool = new ThreadWorkerPool((error) => errors.push(error), { running: 0 })
    workers.threads = pool
    const leaveFirst = pool.join(() => true)
    const leaveLast = pool.join(() => true)
    const images = new ThreadImageWorkers()
    const restore = images.install()
    let recovered: Worker | undefined
    try {
      pool.fill(entry)
      pool.fill(entry)
      await leaveFirst()
      expect(images.created).toHaveLength(1)
      const spare = images.created[0]!
      expect(workers.isIdle(spare)).toBe(true)
      let calls = 0
      const failure = new DOMException("Worker limit", "QuotaExceededError")
      const alwaysFull = (): Worker => {
        calls++
        throw failure
      }
      expect(() => workers.take(alwaysFull)).toThrow(failure)
      expect(calls).toBe(2)
      expect(workers.isIdle(spare)).toBe(false)

      pool.fill(entry)
      const secondSpare = images.created[1]!
      expect(workers.isIdle(secondSpare)).toBe(true)
      let retryCalls = 0
      recovered = workers.take(() => {
        retryCalls++
        if (retryCalls === 1) throw failure
        return new Worker(entry, { type: "module" })
      })
      expect(retryCalls).toBe(2)
      expect(workers.isIdle(secondSpare)).toBe(false)
      expect(recovered).not.toBe(secondSpare)

      await leaveLast()
      expect(images.closed.has(spare)).toBe(true)
      expect(images.closed.has(secondSpare)).toBe(true)
      expect(errors).toEqual([])
    } finally {
      recovered?.terminate()
      workers.dispose()
      await pool.settled().finally(restore)
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "failed idle spare termination retains the Worker handle for retry without rejecting epoch leave",
  async () => {
    const errors: unknown[] = []
    const pool = new ThreadWorkerPool((error) => errors.push(error), { running: 1 })
    const leaveFirst = pool.join(() => true)
    const leaveSecond = pool.join(() => true)
    const images = new ThreadImageWorkers()
    const restore = images.install()
    try {
      pool.fill(entry)
      const spare = images.created[0]!
      const realTerminate = spare.terminate.bind(spare)
      let terminateCalls = 0
      spare.terminate = () => {
        terminateCalls++
        if (terminateCalls === 1) throw new Error("transient terminate refusal")
        return realTerminate()
      }
      expect(pool.discard()).toBe(true)
      expect(terminateCalls).toBe(1)
      await leaveFirst()
      expect(errors.map(String)).toEqual(["Error: transient terminate refusal"])
      await leaveSecond()
      expect(terminateCalls).toBe(2)
      expect(images.closed.has(spare)).toBe(true)
      await pool.settled()
    } finally {
      pool.dispose()
      await pool.settled().finally(restore)
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "persistent idle spare stop failure does not reject epoch release but surfaces at pool disposal",
  async () => {
    const errors: unknown[] = []
    const pool = new ThreadWorkerPool((error) => errors.push(error), { running: 1 })
    const leave = pool.join(() => true)
    const images = new ThreadImageWorkers()
    const restore = images.install()
    let realTerminate: (() => void) | undefined
    try {
      pool.fill(entry)
      const spare = images.created[0]!
      realTerminate = spare.terminate.bind(spare)
      let terminateCalls = 0
      spare.terminate = () => {
        terminateCalls++
        throw new Error("permanent terminate refusal")
      }
      await leave()
      expect(terminateCalls).toBe(1)
      const leaveLater = pool.join(() => true)
      pool.fill(entry)
      expect(images.created.length).toBe(1)
      await leaveLater()
      expect(terminateCalls).toBeGreaterThanOrEqual(2)
      pool.dispose()
      await expect(pool.settled()).rejects.toThrow("permanent terminate refusal")
      expect(errors.length).toBeGreaterThanOrEqual(3)
    } finally {
      realTerminate?.()
      restore()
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
