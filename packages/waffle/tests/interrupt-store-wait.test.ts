import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { beforeEach, expect, test } from "bun:test"
import {
  ADMITTED_STORE_LIMITS,
  CacheStorageAdmittedStore,
  sha256Hex,
  storeWaitMs,
  type AdmittedModuleStore,
} from "../interrupt/admitted-store.js"
import type { StartTimer } from "../interrupt/deadline.js"
import { InterruptModuleCache } from "../interrupt/loader.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"
import {
  MemoryAdmittedStore,
  admittedOrigin,
  emptyWasm,
  ordinarySource,
  tickWasm,
} from "./interrupt-admitted-fixture.js"
import { MemoryCacheStorage, StuckCacheStorage } from "./interrupt-cache-storage-fixture.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

const MIB = 1024 * 1024
const never = () => new Promise<never>(() => {})
const measures = (stage: string) => performance.getEntriesByName(`waffle:program:${stage}`)
const lookups = () =>
  measures("store-open").map((entry) => entry instanceof PerformanceMeasure && entry.detail.result)

beforeEach(() => performance.clearMeasures())

/** Deadlines that pass only when the test says so. */
class ManualTimer {
  readonly waits: number[] = []
  private readonly running = new Set<() => void>()

  readonly start: StartTimer = (expired, ms) => {
    this.waits.push(ms)
    this.running.add(expired)
    return () => this.running.delete(expired)
  }

  get pending(): number {
    return this.running.size
  }

  expire(): void {
    for (const expired of this.running) expired()
  }
}

/** Lets every settled promise and its followers run. */
const drain = () => new Promise<void>((resolve) => setImmediate(resolve))

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await drain()
}

function loader(store: AdmittedModuleStore, timer: ManualTimer) {
  return new InterruptModuleCache(16, store, {}, { startTimer: timer.start })
}

test("a cache that never answers delays one start by its limit and later starts not at all", async () => {
  const timer = new ManualTimer()
  let opens = 0
  const cache = loader(
    {
      waitMs: () => 100,
      open: () => {
        opens++
        return never()
      },
      put: never,
    },
    timer,
  )
  const first = cache.compile(emptyWasm())
  await until(() => timer.pending === 1)
  expect(measures("admit")).toHaveLength(0)
  timer.expire()
  expect(await first).toBeInstanceOf(WebAssembly.Module)
  expect(await cache.compile(tickWasm())).toBeInstanceOf(WebAssembly.Module)
  expect([opens, timer.waits, timer.pending]).toEqual([1, [100], 0])
  expect(lookups()).toEqual(["late"])
})

test("a late answer is dropped without a second compile, and the next start asks again", async () => {
  const timer = new ManualTimer()
  const admitted = rewriteInterrupts(emptyWasm())
  const answer = Promise.withResolvers<void>()
  let canceled = 0
  let opens = 0
  const cache = loader(
    {
      waitMs: () => 100,
      async open() {
        if (++opens > 1) return undefined
        await answer.promise
        const body = new ReadableStream({ cancel: () => void canceled++ })
        return { response: new Response(body), admittedSha256: await sha256Hex(admitted) }
      },
      async put() {},
    },
    timer,
  )
  const first = cache.compile(emptyWasm())
  await until(() => timer.pending === 1)
  timer.expire()
  const module = await first
  answer.resolve()
  await until(() => canceled === 1)
  expect(await cache.compile(emptyWasm())).toBe(module)
  expect(measures("compile")).toHaveLength(1)
  await cache.compile(tickWasm())
  expect(opens).toBe(2)
  expect(lookups()).toEqual(["late", "miss"])
})

test("a body that never ends counts as no answer", async () => {
  const timer = new ManualTimer()
  const cache = loader(
    {
      waitMs: () => 100,
      open: async () => ({
        response: new Response(new ReadableStream()),
        admittedSha256: "0".repeat(64),
      }),
      put: never,
    },
    timer,
  )
  const start = cache.compile(emptyWasm())
  await until(() => timer.pending === 1)
  timer.expire()
  expect(await start).toBeInstanceOf(WebAssembly.Module)
  expect(measures("admit")).toHaveLength(1)
})

test("an answer in time is the only work a start does, and its deadline ends with it", async () => {
  const store = new MemoryAdmittedStore()
  await new InterruptModuleCache(16, store).compile(emptyWasm())
  await store.stored
  performance.clearMeasures()
  const timer = new ManualTimer()
  await loader(store, timer).compile(emptyWasm())
  expect([measures("admit").length, measures("compile").length, timer.pending]).toEqual([0, 1, 0])
  expect(lookups()).toEqual(["hit"])
})

test("a failed lookup prepares the program at once", async () => {
  const timer = new ManualTimer()
  const storage = new MemoryCacheStorage()
  storage.match = async () => {
    throw new DOMException("closed", "InvalidStateError")
  }
  const store = new CacheStorageAdmittedStore(
    storage,
    admittedOrigin,
    ADMITTED_STORE_LIMITS,
    () => 100,
  )
  expect(await loader(store, timer).compile(emptyWasm())).toBeInstanceOf(WebAssembly.Module)
  expect(timer.pending).toBe(0)
  expect(measures("store-error")).toHaveLength(1)
  expect(lookups()).toEqual(["miss"])
})

test("small programs skip the store, and larger ones wait in proportion to their size", async () => {
  expect([0, 1, 4 * MIB - 1].map(storeWaitMs)).toEqual([0, 0, 0])
  expect([4 * MIB, 100 * MIB].map(storeWaitMs)).toEqual([80, 2000])
  const storage = new StuckCacheStorage()
  const cache = new InterruptModuleCache(16, new CacheStorageAdmittedStore(storage, admittedOrigin))
  expect(await cache.compile(emptyWasm())).toBeInstanceOf(WebAssembly.Module)
  expect(storage.calls).toEqual([])
})

test("one write per program is under way, and a cache that never opens lets go of the bytes", async () => {
  const timer = new ManualTimer()
  const storage = new StuckCacheStorage()
  const store = new CacheStorageAdmittedStore(
    storage,
    admittedOrigin,
    ADMITTED_STORE_LIMITS,
    () => 100,
    timer.start,
  )
  const large = new Uint8Array(40 * MIB)
  const first = store.put(ordinarySource("a"), large)
  await store.put(ordinarySource("a"), large)
  expect(storage.calls).toEqual(["open"])
  // Two of these together would hold more than writes may.
  await store.put(ordinarySource("b"), large)
  expect(storage.calls).toEqual(["open"])
  timer.expire()
  await first
  expect(measures("store-error")).toHaveLength(1)
  // The bytes are free again, but the first program's own write has still not ended.
  await store.put(ordinarySource("a"), large)
  expect(storage.calls).toEqual(["open"])
  const second = store.put(ordinarySource("b"), large)
  expect(storage.calls).toEqual(["open", "open"])
  timer.expire()
  await second
  expect(timer.pending).toBe(0)
})

test("a write under way does not hold back a start, and a finished one allows the next", async () => {
  const storage = new MemoryCacheStorage()
  const open = storage.open.bind(storage)
  const release = Promise.withResolvers<void>()
  let opens = 0
  storage.open = async (name) => {
    opens++
    await release.promise
    return open(name)
  }
  const store = new CacheStorageAdmittedStore(
    storage,
    admittedOrigin,
    ADMITTED_STORE_LIMITS,
    () => 100,
  )
  const source = ordinarySource(await sha256Hex(emptyWasm()))
  await new InterruptModuleCache(16, store).compile(emptyWasm())
  await new InterruptModuleCache(16, store).compile(emptyWasm())
  await until(() => opens > 0)
  expect(opens).toBe(1)
  release.resolve()
  await until(() => measures("store-put").length === 1)
  await store.put(source, rewriteInterrupts(emptyWasm()))
  expect(opens).toBe(2)
  expect(await store.open(source)).toBeDefined()
})

test("programs run and disposal ends while the browser's cache never answers", () => {
  const fixture = fileURLToPath(new URL("./fixtures/stuck-store-realm.ts", import.meta.url))
  execFileSync(process.execPath, [fixture], { timeout: SUBPROCESS_TEST_MS, stdio: "pipe" })
})
