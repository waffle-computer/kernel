import { afterEach, expect, test } from "bun:test"
import { existsSync, statSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { MAX_PROCESS_THREADS, MAX_RUNTIME_THREADS } from "../core/control/thread-limits.js"
import type { SharedGuestImages } from "../browser/process-broker/image-records.js"
import { ThreadWorkerPool } from "../browser/process-broker/threads/worker-pool.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { THREAD_PRELOAD } from "../browser/worker/preload.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { call, guestModule, i32, spawnImport, wait32 } from "./threads-guest-module.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"
import { until } from "./threads-runtime-regression-controls.js"

useGlobalWorkerRestore(afterEach)

const FIRST = 0
const SECOND = 4
const THIRD = 8
const FINISH = 12
const HOLD = 16
const DROP = 0x1a
const spawn = i32(0).concat(call(0), [DROP])

/** Each thread ends before main starts the next, or exits. */
const sequentialSource = guestModule({
  imports: [spawnImport],
  initial: wait32(FIRST).concat(spawn, wait32(SECOND), spawn, wait32(FINISH)),
})

/** Both threads run at once, so the second can't take the first one's Worker. */
const overlappingSource = guestModule({
  imports: [spawnImport],
  initial: wait32(FIRST).concat(spawn, wait32(SECOND), spawn, wait32(FINISH)),
  secondary: wait32(HOLD),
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
    await withThreadProgram(overlappingSource, async (images, runtime) => {
      const command = runtime.spawn("/bin/spare")
      void command.result.catch(() => {})
      await until(() => images.images.size === 1)
      expect(images.preloads.size).toBe(0)
      images.signal(FIRST)
      await until(() => images.started.has(2))
      expect(images.preloads.size).toBe(1)
      const spare = Array.from(images.preloads.keys())[0]!
      expect(images.preloads.get(spare)).toEqual({ type: THREAD_PRELOAD })
      expect(images.images.has(spare)).toBe(false)
      images.signal(SECOND)
      await until(() => images.started.has(3))
      expect(images.tids.get(spare)).toBe(3)
      const replacements = Array.from(images.preloads.keys()).filter((w) => !images.images.has(w))
      expect(replacements.length).toBeGreaterThanOrEqual(1)
      images.signal(HOLD)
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
      overlappingSource,
      async (images, runtime) => {
        const command = runtime.spawn("/bin/spare")
        void command.result.catch(() => {})
        await until(() => images.images.size === 1)
        images.signal(FIRST)
        await until(() => images.started.has(2))
        const spare = Array.from(images.preloads.keys())[0]!
        images.refusedThreadPosts = 1
        images.signal(SECOND)
        await until(() => images.stopped.has(spare))
        images.signal(HOLD)
        images.signal(FINISH)
        expect((await command.result).exit?.code).toBe(0)
        // The process does not wait for the exit of a Worker it never gave a guest.
        await until(() => images.closed.has(spare), "the refused spare's exit")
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
        overlappingSource,
        async (images, runtime) => {
          const command = runtime.spawn("/bin/spare")
          void command.result.catch(() => {})
          await until(() => images.images.size === 1)
          images.signal(FIRST)
          await until(() => images.started.has(2))
          const spare = Array.from(images.preloads.keys())[0]!
          images.signal(SECOND)
          await until(() => images.retired(3))
          expect(images.tids.get(spare)).toBe(3)
          expect(images.started.has(3)).toBe(false)
          images.signal(HOLD)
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

test(
  "a failed speculative worker implementation import after claim refuses only the new thread and keeps main alive",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "waffle-preload-impl-fail-"))
    try {
      const realEntry = await Bun.file(
        new URL("../browser/preview1-worker.ts", import.meta.url),
      ).text()
      const realPreload = await Bun.file(
        new URL("../browser/worker/preload.ts", import.meta.url),
      ).text()
      const realWorkerHref = new URL("../browser/worker.ts", import.meta.url).href
      const loadedLog = join(directory, "loaded.log")
      const failNextMarker = join(directory, "fail-next")
      const loadingMarker = join(directory, "spare-loading")
      const failMarker = join(directory, "release-fail")
      await mkdir(join(directory, "worker"))
      await writeFile(join(directory, "worker/preload.ts"), realPreload)
      await writeFile(join(directory, "preview1-worker.ts"), realEntry)
      await writeFile(
        join(directory, "worker.ts"),
        [
          `import { appendFileSync, existsSync, writeFileSync } from "node:fs"`,
          `if (existsSync(${JSON.stringify(failNextMarker)})) {`,
          `  writeFileSync(${JSON.stringify(loadingMarker)}, "")`,
          `  while (!existsSync(${JSON.stringify(failMarker)})) await new Promise((resolve) => setTimeout(resolve, 5))`,
          `  throw new Error("speculative implementation import failed")`,
          `}`,
          `const real = await import(${JSON.stringify(realWorkerHref)})`,
          `appendFileSync(${JSON.stringify(loadedLog)}, "x")`,
          `export const bootstrapObservedPreview1 = real.bootstrapObservedPreview1`,
          `export const bootstrapPreview1 = real.bootstrapPreview1`,
          `export const preloadThread = real.preloadThread`,
        ].join("\n"),
      )
      const entryUrl = pathToFileURL(join(directory, "preview1-worker.ts"))
      const threeAtOnceSource = guestModule({
        imports: [spawnImport],
        initial: wait32(FIRST).concat(
          spawn,
          wait32(SECOND),
          spawn,
          wait32(THIRD),
          spawn,
          wait32(FINISH),
        ),
        secondary: wait32(HOLD),
      })
      await withThreadProgram(
        threeAtOnceSource,
        async (images, runtime) => {
          const command = runtime.spawn("/bin/spare")
          void command.result.catch(() => {})
          await until(() => images.images.size === 1)
          images.signal(FIRST)
          await until(() => images.started.has(2))
          await until(() => existsSync(loadedLog) && statSync(loadedLog).size === 3)
          await writeFile(failNextMarker, "")
          images.signal(SECOND)
          await until(() => images.started.has(3))
          await until(() => existsSync(loadingMarker))
          const spare = Array.from(images.preloads.keys())[1]!
          images.signal(THIRD)
          await until(() => images.tids.get(spare) === 4)
          await writeFile(failMarker, "")
          await until(() => images.stopped.has(spare) && images.closed.has(spare))
          expect(images.started.has(4)).toBe(false)
          images.signal(HOLD)
          images.signal(FINISH)
          expect((await command.result).exit?.code).toBe(0)
        },
        (errors) => {
          expect(errors).toHaveLength(1)
          expect(errors[0]).toStartWith("Error: thread 4: ")
          expect(errors[0]).toContain("speculative implementation import failed")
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
const owner = {} as SharedGuestImages
const pageOf = (running: number) => ({ running, workerLeaving() {} })

test(
  "Worker capacity goes to demand before a shared spare, recovering on retry",
  async () => {
    const workers = new ReadyWorkerPool()
    const errors: unknown[] = []
    const pool = new ThreadWorkerPool((error) => errors.push(error), pageOf(0))
    workers.threads = pool
    const leaveFirst = pool.join(() => true)
    const leaveLast = pool.join(() => true)
    const images = new ThreadImageWorkers()
    const restore = images.install()
    let recovered: Worker | undefined
    try {
      pool.fill(entry, owner)
      pool.fill(entry, owner)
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

      // Refill stays suppressed until the discarded spare's physical exit proof settles.
      pool.fill(entry, owner)
      expect(images.created).toHaveLength(1)
      await pool.settled()
      expect(images.closed.has(spare)).toBe(true)

      pool.fill(entry, owner)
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
    const pool = new ThreadWorkerPool((error) => errors.push(error), pageOf(1))
    const leaveFirst = pool.join(() => true)
    const leaveSecond = pool.join(() => true)
    const images = new ThreadImageWorkers()
    const restore = images.install()
    try {
      pool.fill(entry, owner)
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

async function withSparePool(
  run: (context: {
    readonly errors: unknown[]
    readonly pool: ThreadWorkerPool
    readonly leave: () => Promise<void>
    readonly images: ThreadImageWorkers
    readonly spare: Worker
    readonly realTerminate: () => void
  }) => Promise<void>,
) {
  const errors: unknown[] = []
  const pool = new ThreadWorkerPool((error) => errors.push(error), pageOf(1))
  const leave = pool.join(() => true)
  const images = new ThreadImageWorkers()
  const restore = images.install()
  let realTerminate: (() => void) | undefined
  try {
    pool.fill(entry, owner)
    const spare = images.created[0]!
    realTerminate = spare.terminate.bind(spare)
    await run({ errors, pool, leave, images, spare, realTerminate })
  } finally {
    realTerminate?.()
    for (const worker of images.created.slice(1)) worker.terminate()
    restore()
  }
}

test(
  "persistent idle spare stop failure does not reject epoch release but surfaces at pool disposal",
  async () => {
    await withSparePool(async ({ errors, pool, leave, images, spare }) => {
      let terminateCalls = 0
      spare.terminate = () => {
        terminateCalls++
        throw new Error("permanent terminate refusal")
      }
      await leave()
      expect(terminateCalls).toBe(1)
      const leaveLater = pool.join(() => true)
      pool.fill(entry, owner)
      expect(images.created).toHaveLength(1)
      await leaveLater()
      expect(terminateCalls).toBeGreaterThanOrEqual(2)
      pool.dispose()
      await expect(pool.settled()).rejects.toThrow("permanent terminate refusal")
      expect(errors.length).toBeGreaterThanOrEqual(3)
    })
  },
  SUBPROCESS_TEST_MS,
)

test(
  "an in-flight async stop retry blocks further spare allocation until termination settles",
  async () => {
    await withSparePool(async ({ errors, pool, leave, images, spare, realTerminate }) => {
      let terminateCalls = 0
      const retryStop = Promise.withResolvers<void>()
      spare.terminate = (() => {
        terminateCalls++
        if (terminateCalls === 1) return Promise.reject(new Error("async terminate refusal"))
        return retryStop.promise
      }) as unknown as () => void
      expect(pool.discard()).toBe(true)
      await until(() => errors.length === 1)
      // First fill triggers retry attempt 2 (still pending); second fill must not create another spare.
      pool.fill(entry, owner)
      pool.fill(entry, owner)
      expect(terminateCalls).toBe(2)
      expect(images.created).toHaveLength(1)
      realTerminate()
      retryStop.resolve()
      await pool.settled()
      pool.fill(entry, owner)
      expect(images.created).toHaveLength(2)
      await leave()
      pool.dispose()
      await pool.settled()
    })
  },
  SUBPROCESS_TEST_MS,
)

test(
  "a reasonless stop rejection still rejects pool disposal and retains the unstopped Worker",
  async () => {
    await withSparePool(async ({ errors, pool, leave, images, spare }) => {
      let terminateCalls = 0
      spare.terminate = (() => {
        terminateCalls++
        return Promise.reject(undefined)
      }) as unknown as () => void
      await leave()
      expect(terminateCalls).toBe(1)
      const leaveLater = pool.join(() => true)
      pool.fill(entry, owner)
      expect(images.created).toHaveLength(1)
      await leaveLater()
      pool.dispose()
      const outcome = await pool.settled().then(
        () => ({ rejected: false as const }),
        (reason: unknown) => ({ rejected: true as const, reason }),
      )
      expect(outcome).toEqual({ rejected: true, reason: undefined })
      expect(errors.length).toBeGreaterThanOrEqual(2)
    })
  },
  SUBPROCESS_TEST_MS,
)

test("fill respects both per-process room and runtime thread cap", async () => {
  const imagesState = pageOf(1)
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
    pool.fill(source, owner)
    expect(attempts).toBe(0)
    room = true
    imagesState.running = MAX_RUNTIME_THREADS
    pool.fill(source, owner)
    expect(attempts).toBe(0)
    imagesState.running = MAX_RUNTIME_THREADS - 1
    pool.fill(source, owner)
    expect(attempts).toBe(1)
  } finally {
    await leave()
    pool.dispose()
    await pool.settled()
  }
})
