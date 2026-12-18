import { afterAll, expect, test } from "bun:test"
import { NetProtocol, NetType } from "../browser/net/endpoints.ts"
import { NET_DOMAIN_INET4 } from "../browser/net/socket-lane-layout.ts"
import { createRuntimeNetImports, type SocketAbiOptions } from "../browser/worker/socket-abi.ts"
import { EMFILE } from "../core/control/errno.ts"
import { memoryViews } from "../core/memory-views.ts"
import { wasmMemoryByteLengthReader } from "../proc/intrinsics.ts"
import type { GrowRequest } from "./fixtures/memory-grow-worker.ts"
import { replaceNativeProperty } from "./fixtures/native-property.ts"
import { missedPrivatePages } from "./fixtures/memory-private-growth.ts"
import { publishRequest, readPublishedPages } from "./fixtures/memory-publish.ts"
import { makeResizable, type ConvertibleMemory } from "./fixtures/resizable-memory.ts"

const PAGE = 65536
const MARK = 42
/** Enough growths for the engine to optimize the reader while another thread keeps growing. */
const REMOTE_GROWTHS = 2000
/** Enough growths without a pause for many of them to land inside an import. */
const RACING_GROWTHS = 16_000
/** Few, because Bun can crash once it optimizes code that uses a resizable private memory. */
const PRIVATE_GROWTHS = 20

const grower = new Worker(new URL("./fixtures/memory-grow-worker.ts", import.meta.url).href)
afterAll(() => grower.terminate())

function growElsewhere(memory: WebAssembly.Memory, pages: number, times = 1): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>()
  grower.onmessage = (event: MessageEvent<number>) => resolve(event.data)
  grower.onerror = (event) => reject(new Error(event.message))
  grower.postMessage({ memory, pages, times } satisfies GrowRequest)
  return promise
}

function expectWholeMemory(memory: WebAssembly.Memory, pages: number): void {
  const views = memoryViews(memory)
  const size = pages * PAGE
  expect(views.bytes().byteLength).toBe(size)
  expect(views.view().byteLength).toBe(size)
  expect(views.range(size - 1, 1).length).toBe(1)
  expect(views.range(size, 0).length).toBe(0)
  expect(() => views.range(size, 1)).toThrow(RangeError)
}

for (const { shared, resizePrivateMemory, keptLength } of [
  // A kept view stays as long as it was, is detached, or follows the memory.
  { shared: true, resizePrivateMemory: false, keptLength: PAGE },
  { shared: true, resizePrivateMemory: true, keptLength: PAGE },
  { shared: false, resizePrivateMemory: false, keptLength: 0 },
  { shared: false, resizePrivateMemory: true, keptLength: 2 * PAGE },
])
  test(`the views cover each page added by this thread, shared=${shared}, resize=${resizePrivateMemory}`, () => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 3, shared })
    const views = memoryViews(memory, { resizePrivateMemory })
    expect(memoryViews(memory)).toBe(views)
    const kept = views.bytes()
    expect(views.bytes()).toBe(kept)
    views.view().setUint32(8, MARK, true)
    memory.grow(0)
    expectWholeMemory(memory, 1)
    memory.grow(1)
    expectWholeMemory(memory, 2)
    expect(views.view().getUint32(8, true)).toBe(MARK)
    views.bytes()[PAGE] = MARK
    expect(new Uint8Array(memory.buffer)[PAGE]).toBe(MARK)
    expect(kept.byteLength).toBe(keptLength)
  })

test("in Bun a private memory keeps its fixed-length buffer", () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 })
  const { buffer } = memory
  expect(memoryViews(memory).bytes().buffer).toBe(buffer)
  expect(memory.buffer).toBe(buffer)
  expect(Reflect.get(buffer, "resizable")).toBe(false)
})

test("a private memory made resizable keeps one buffer as it grows", () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 })
  const { buffer } = memoryViews(memory, { resizePrivateMemory: true }).bytes()
  expect(Reflect.get(buffer, "resizable")).toBe(true)
  memory.grow(1)
  expect(memoryViews(memory).bytes().buffer).toBe(buffer)
  expectWholeMemory(memory, 2)
})

test("a private memory the engine refuses to make resizable keeps its fixed-length buffer", () => {
  const memory: ConvertibleMemory = new WebAssembly.Memory({ initial: 1 })
  memory.toResizableBuffer = () => {
    throw new TypeError("Memory must have a maximum")
  }
  const { buffer } = memory
  expect(memoryViews(memory, { resizePrivateMemory: true }).bytes().buffer).toBe(buffer)
  memory.grow(1)
  expectWholeMemory(memory, 2)
})

for (const resizePrivateMemory of [false, true])
  test(`an import reaches pages its guest or it just added, resize=${resizePrivateMemory}`, async () => {
    for (const maximum of [undefined, 2 * PRIVATE_GROWTHS + 1]) {
      const memory = new WebAssembly.Memory({ initial: 1, maximum })
      const missed = await missedPrivatePages(memory, PRIVATE_GROWTHS, { resizePrivateMemory })
      expect(missed).toBe(0)
    }
  })

test("a shared memory keeps one growable buffer, and growth needs no new one", () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 3, shared: true })
  const { buffer } = memoryViews(memory).bytes()
  expect(Reflect.get(buffer, "growable")).toBe(true)
  memory.grow(1)
  expect(memoryViews(memory).bytes().buffer).toBe(buffer)
  expect(memoryViews(memory).range(PAGE, 1).buffer).toBe(buffer)
  expect(memory.buffer === buffer).toBe(true)
})

for (const shared of [false, true])
  test(`a memory its embedder made resizable gets views of fixed length, shared=${shared}`, () => {
    for (const early of [false, true]) {
      const memory = new WebAssembly.Memory({ initial: 1, maximum: 3, shared })
      if (early) memoryViews(memory)
      const readLength = wasmMemoryByteLengthReader(memory)
      const buffer = makeResizable(memory)
      expect(readLength()).toBe(PAGE)
      expectWholeMemory(memory, 1)
      const kept = memoryViews(memory).bytes()
      const keptView = memoryViews(memory).view()
      expect(kept.buffer).toBe(buffer)
      memory.grow(1)
      expect(kept.byteLength).toBe(PAGE)
      expect(keptView.byteLength).toBe(PAGE)
      expect(readLength()).toBe(2 * PAGE)
      expectWholeMemory(memory, 2)
    }
  })

for (const resizePrivateMemory of [false, true])
  test(`a memory without pages gets views once it grows, resize=${resizePrivateMemory}`, () => {
    const memory = new WebAssembly.Memory({ initial: 0, maximum: 1 })
    expect(memoryViews(memory, { resizePrivateMemory }).bytes().byteLength).toBe(0)
    memory.grow(1)
    expectWholeMemory(memory, 1)
  })

test("the views and the length reader cover pages another thread added", async () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 8, shared: true })
  const views = memoryViews(memory)
  const readLength = wasmMemoryByteLengthReader(memory)
  const kept = views.bytes()
  const keptView = views.view()
  expect(readLength()).toBe(PAGE)
  expect(await growElsewhere(memory, 0)).toBe(1)
  expect(readLength()).toBe(PAGE)
  for (const pages of [1, 2]) {
    const address = (await growElsewhere(memory, pages)) * PAGE
    expect(views.bytes()[address]).toBe(MARK)
    expect(views.view().getUint8(address)).toBe(MARK)
    expect(views.range(address, 1)[0]).toBe(MARK)
    expect(readLength()).toBe(address + pages * PAGE)
    expectWholeMemory(memory, address / PAGE + pages)
  }
  expect(kept.byteLength).toBe(PAGE)
  expect(keptView.byteLength).toBe(PAGE)
})

// The address goes through the memory itself, so no message or event loop turn separates the
// growth from its use.
test("an address in a page another thread adds is readable as soon as it is published", async () => {
  const request = publishRequest(REMOTE_GROWTHS)
  const publisher = new Worker(new URL("./fixtures/memory-publish-worker.ts", import.meta.url).href)
  try {
    const ready = Promise.withResolvers<void>()
    publisher.onmessage = () => ready.resolve()
    publisher.onerror = (event) => ready.reject(new Error(event.message))
    publisher.postMessage(request)
    await ready.promise
    expect(await readPublishedPages(request)).toBe(0)
    expectWholeMemory(request.memory, REMOTE_GROWTHS + 1)
  } finally {
    publisher.terminate()
  }
}, 60_000)

test("a socket import returns an errno while another thread grows the memory", async () => {
  const pages = RACING_GROWTHS + 1
  const memory = new WebAssembly.Memory({ initial: 1, maximum: pages, shared: true })
  memoryViews(memory)
  const client = { socket: () => ({ errno: EMFILE }) }
  const net = createRuntimeNetImports({
    client,
    memory: () => memory,
    checkActive() {},
  } as unknown as SocketAbiOptions)
  const grown = growElsewhere(memory, 1, RACING_GROWTHS)
  const seen = new Set<unknown>()
  const deadline = performance.now() + 30_000
  while (memory.buffer.byteLength < pages * PAGE && performance.now() < deadline)
    try {
      seen.add(net.socket!(NET_DOMAIN_INET4, NetType.STREAM, NetProtocol.TCP, 0))
    } catch (error) {
      seen.add(String(error))
    }
  expect(await grown).toBe(1)
  expect(Array.from(seen)).toEqual([EMFILE])
}, 60_000)

test("guest JavaScript that redefines a view's length does not hide growth", () => {
  const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object
  for (const shared of [true, false]) {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared })
    const views = memoryViews(memory)
    const restore = replaceNativeProperty(typedArray, "length", { get: () => PAGE })
    let reached: number | undefined
    try {
      memory.grow(1)
      const bytes = views.bytes()
      bytes[2 * PAGE - 1] = MARK
      reached = bytes[2 * PAGE - 1]
    } finally {
      restore()
    }
    expect(reached).toBe(MARK)
  }
})
