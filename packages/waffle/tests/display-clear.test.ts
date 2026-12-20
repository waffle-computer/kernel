import { afterEach, expect, test } from "bun:test"
import { createDisplayOwner, DisplayPixelFormat } from "../browser/display/owner.js"
import {
  ServiceMessageType as Message,
  type DisplayServiceRequest,
  type ServiceBootstrap,
  type DisplayServiceReply,
} from "../browser/display/service-protocol.js"
import {
  makeShmFrame,
  mockDomEnvironment,
  mockHtmlCanvas,
  createVisibleOffscreen,
} from "./fixtures/display/mock-display.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

async function fixture(budget = 1000) {
  const { flushRaf, rafCallbacks } = mockDomEnvironment(cleanup)
  let painted = true
  let terminated = false
  let reads = 0
  let onRead: ((count: number) => void) | undefined
  const changes = new EventTarget()
  const doc = Object.assign(document, {
    addEventListener: changes.addEventListener.bind(changes),
    removeEventListener: changes.removeEventListener.bind(changes),
    createElement: () => ({
      getContext: () => ({
        canvas: { width: 128 },
        drawImage() {},
        getImageData() {
          reads++
          onRead?.(reads)
          const data = new Uint8ClampedArray(64)
          if (painted) data[63] = 255
          return { data }
        },
      }),
    }),
  })
  const worker = {
    onerror: null as (() => void) | null,
    onmessage: null as ((e: MessageEvent<DisplayServiceReply>) => void) | null,
    postMessage(message: DisplayServiceRequest | ServiceBootstrap) {
      if (message.type === Message.shmPresent && message.requestId !== undefined) {
        const data = { type: Message.shmPresented, id: message.id, requestId: message.requestId }
        this.onmessage?.(new MessageEvent("message", { data }))
      }
      if (message.type === Message.dispose) {
        const data = {
          type: Message.disposed,
          clearDeadline: performance.timeOrigin + performance.now() + budget,
        }
        this.onmessage?.(new MessageEvent("message", { data }))
      }
    },
    terminate() {
      terminated = true
    },
  }
  const owner = createDisplayOwner(() => {}, { worker: () => worker as unknown as Worker })
  cleanup.push(() => owner.dispose())
  const canvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(1).canvas), {
    ownerDocument: doc,
    isConnected: true,
  })
  await owner.display
    .createSurface(canvas)
    .presentShm(makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888))
  return {
    owner,
    flushRaf,
    rafCallbacks,
    duringRead(fn: (count: number) => void) {
      onRead = fn
    },
    fail() {
      worker.onerror?.()
    },
    clear() {
      painted = false
    },
    get terminated() {
      return terminated
    },
    get reads() {
      return reads
    },
    hide() {
      Object.assign(doc, { visibilityState: "hidden" })
      changes.dispatchEvent(new Event("visibilitychange"))
    },
  }
}

test("a healthy clear keeps the Worker until the page sees the last opaque pixel disappear", async () => {
  const f = await fixture()
  const result = f.owner.dispose()
  await new Promise<void>((r) => setImmediate(r))
  expect(f.terminated).toBe(false)
  f.flushRaf()
  expect(f.reads).toBeGreaterThan(0)
  expect(f.terminated).toBe(false)
  f.clear()
  f.flushRaf()
  await result
  expect(f.terminated).toBe(true)
})
test("an already hidden page never needs a rendering callback to retire", async () => {
  const f = await fixture()
  f.hide()
  await f.owner.dispose()
  expect(f.terminated).toBe(true)
  expect(f.reads).toBe(0)
})
test("suspension while the clear is pending releases the worker without another frame", async () => {
  const f = await fixture()
  const result = f.owner.dispose()
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.terminated).toBe(false)
  f.hide()
  await result
  expect(f.terminated).toBe(true)
  const reads = f.reads
  f.flushRaf()
  expect(f.reads).toBe(reads)
})
test("the worker's expired clear budget grants no new page wait", async () => {
  const f = await fixture(-1)
  await f.owner.dispose()
  expect(f.reads).toBe(0)
  expect(f.terminated).toBe(true)
})

test("hide inside the retry read leaves no queued frame", async () => {
  const f = await fixture()
  f.duringRead((count) => {
    if (count === 2) f.hide()
  })
  const result = f.owner.dispose()
  await new Promise<void>((r) => setImmediate(r))
  f.flushRaf()
  await result
  expect(f.reads).toBe(2)
  expect(f.rafCallbacks).toHaveLength(0)
  f.flushRaf()
  expect(f.reads).toBe(2)
})

test("failure inside the first read cancels the check before it reschedules", async () => {
  const f = await fixture()
  f.duringRead(() => f.fail())
  await f.owner.dispose()
  expect(f.reads).toBe(1)
  expect(f.terminated).toBe(true)
  expect(f.rafCallbacks).toHaveLength(0)
})
