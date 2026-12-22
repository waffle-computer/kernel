import { expect, test } from "bun:test"
import {
  ADMITTED_CACHE_PREFIX,
  ADMITTED_DIGEST_HEADER,
  ADMITTED_STORE_LIMITS,
  CacheStorageAdmittedStore,
  admittedKey,
  cacheStorageAdmittedStore,
  interruptTransformId,
  sha256Hex,
} from "../interrupt/admitted-store.js"
import { INTERRUPT_REWRITER_REVISION } from "../interrupt/rewriter-internal.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"
import { emptyWasm, ordinarySource } from "./interrupt-admitted-fixture.js"
import { MemoryCacheStorage } from "./interrupt-cache-storage-fixture.js"

const origin = "https://example.test"
const hash = "a".repeat(64)

test("identity binds revision, current rewrite options and resource limits", () => {
  const id = interruptTransformId()
  expect(id).toContain(`interrupt-r${INTERRUPT_REWRITER_REVISION}-countdown-4096`)
  for (const limit of Object.values(ADMITTED_STORE_LIMITS)) expect(id).toContain(String(limit))
  expect(admittedKey(origin, ordinarySource(hash))).toBe(
    `${origin}/__waffle/admitted/${id}/${hash}.wasm`,
  )
  expect(interruptTransformId({ ...ADMITTED_STORE_LIMITS, maxEntries: 1 })).not.toBe(id)
})

test("stored bodies have exactly identity encoding, size and admitted digest headers", async () => {
  const storage = new MemoryCacheStorage()
  const store = new CacheStorageAdmittedStore(storage, origin)
  const bytes = rewriteInterrupts(emptyWasm())
  await store.put(ordinarySource(hash), bytes)
  const entry = (await store.open(ordinarySource(hash)))!
  expect(Array.from(entry.response.headers.keys()).toSorted()).toEqual([
    "content-length",
    "content-type",
    ADMITTED_DIGEST_HEADER,
  ])
  expect(entry.response.headers.get("content-type")).toBe("application/wasm")
  expect(entry.response.headers.get("content-length")).toBe(String(bytes.length))
  expect(entry.admittedSha256).toBe(await sha256Hex(bytes))
  expect(new Uint8Array(await entry.response.arrayBuffer())).toEqual(bytes)
})

test("obsolete cleanup touches only the exact admitted cache prefix", async () => {
  const storage = new MemoryCacheStorage()
  for (const name of ["waffle-admitted:other", "waffle-admitted-ish", "http-assets"])
    await storage.open(name)
  const store = new CacheStorageAdmittedStore(storage, origin)
  await store.open(ordinarySource(hash))
  await store.put(ordinarySource(hash), emptyWasm())
  expect(await storage.keys()).toEqual([
    "waffle-admitted-ish",
    "http-assets",
    ADMITTED_CACHE_PREFIX + interruptTransformId(),
  ])
})

test("malformed metadata is a miss, and the next write replaces it", async () => {
  const storage = new MemoryCacheStorage()
  const store = new CacheStorageAdmittedStore(storage, origin)
  await store.open(ordinarySource(hash))
  const cache = await storage.open(ADMITTED_CACHE_PREFIX + interruptTransformId())
  const good = {
    "content-type": "application/wasm",
    "content-length": "8",
    [ADMITTED_DIGEST_HEADER]: hash,
  }
  const invalidHeaders = [
    { ...good, "content-length": "NaN" },
    { ...good, "content-length": "0" },
    { ...good, "content-length": String(ADMITTED_STORE_LIMITS.maxEntryBytes + 1) },
    { ...good, "content-type": "text/plain" },
    { ...good, "content-encoding": "gzip" },
    { ...good, [ADMITTED_DIGEST_HEADER]: "not-a-digest" },
  ]
  for (const headers of invalidHeaders) {
    await cache.put(
      admittedKey(origin, ordinarySource(hash)),
      new Response(emptyWasm(), { headers }),
    )
    expect(await store.open(ordinarySource(hash))).toBeUndefined()
    await store.put(ordinarySource(hash), emptyWasm())
    expect(await store.open(ordinarySource(hash))).toBeDefined()
  }
})

test("entry and byte capacity evict FIFO, and oversized writes do not store", async () => {
  const storage = new MemoryCacheStorage()
  const limits = { maxEntries: 2, maxEntryBytes: 8, maxTotalBytes: 12 }
  const store = new CacheStorageAdmittedStore(storage, origin, limits)
  await store.put(ordinarySource("oversize"), new Uint8Array(9))
  expect(await storage.keys()).toEqual([])
  await store.put(ordinarySource("a"), new Uint8Array(4))
  await store.put(ordinarySource("b"), new Uint8Array(4))
  await store.put(ordinarySource("c"), new Uint8Array(4))
  expect(await store.open(ordinarySource("a"))).toBeUndefined()
  expect(await store.open(ordinarySource("b"))).toBeDefined()
  await store.put(ordinarySource("d"), new Uint8Array(8))
  expect(await store.open(ordinarySource("b"))).toBeUndefined()
  expect(await store.open(ordinarySource("c"))).toBeDefined()
  await store.put(ordinarySource("e"), new Uint8Array(8))
  expect(await store.open(ordinarySource("c"))).toBeUndefined()
  expect(await store.open(ordinarySource("d"))).toBeUndefined()
  expect(await store.open(ordinarySource("e"))).toBeDefined()
})

test("the thirty-third production put evicts only the oldest key", async () => {
  const store = new CacheStorageAdmittedStore(new MemoryCacheStorage(), origin)
  await Promise.all(
    Array.from({ length: 33 }, (_, i) => store.put(ordinarySource(String(i)), emptyWasm())),
  )
  expect(await store.open(ordinarySource("0"))).toBeUndefined()
  expect(await store.open(ordinarySource("1"))).toBeDefined()
  expect(await store.open(ordinarySource("32"))).toBeDefined()
})

test("storage errors are visible and a later operation can recover", async () => {
  const storage = new MemoryCacheStorage()
  const open = storage.open.bind(storage)
  const match = storage.match.bind(storage)
  const fail = async () => {
    throw new DOMException("quota", "QuotaExceededError")
  }
  storage.open = fail
  storage.match = fail
  const store = new CacheStorageAdmittedStore(storage, origin)
  performance.clearMeasures()
  expect(await store.open(ordinarySource(hash))).toBeUndefined()
  await store.put(ordinarySource(hash), emptyWasm())
  expect(performance.getEntriesByName("waffle:program:store-error")).toHaveLength(2)
  storage.open = open
  storage.match = match
  await store.put(ordinarySource(hash), emptyWasm())
  expect(await store.open(ordinarySource(hash))).toBeDefined()
})

test("unavailable caches and non-http origins preserve admission-only mode", () => {
  const descriptors = ["caches", "location"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  try {
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: new MemoryCacheStorage(),
    })
    Object.defineProperty(globalThis, "location", { configurable: true, value: { origin } })
    expect(cacheStorageAdmittedStore()).not.toBeNull()
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { origin: "file://" },
    })
    expect(cacheStorageAdmittedStore()).toBeNull()
    Object.defineProperty(globalThis, "location", { configurable: true, value: { origin } })
    Reflect.deleteProperty(globalThis, "caches")
    expect(cacheStorageAdmittedStore()).toBeNull()
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
