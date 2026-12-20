import { afterEach, expect, test } from "bun:test"
import { graphicsSessionOwner } from "../browser/display/eligibility.js"
import { gpuPayloadLayout } from "../browser/display/generated/graphics-layout.js"
import {
  createDisplayOwner,
  DisplayPixelFormat,
  type DisplayGpuClient,
} from "../browser/display/owner.js"
import { GraphicsMessage, type GraphicsOpen } from "../browser/display/protocol.js"
import {
  ServiceMessageType as Message,
  type DisplayServiceRequest,
  type ServiceBootstrap,
  type DisplayServiceReply,
} from "../browser/display/service-protocol.js"
import { isObservablePlaceholder, observeClear } from "../browser/display/visible-clear.js"
import {
  makeShmFrame,
  mockDomEnvironment,
  mockHtmlCanvas,
  createVisibleOffscreen,
  replaceGlobal,
} from "./fixtures/display/mock-display.js"
import { enrollGraphics } from "./fixtures/gpu/service-access.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

interface FixtureOptions {
  readonly budget?: number
  readonly width?: number
  readonly height?: number
  readonly onCreateElement?: () => void
}

function makeScratch(
  state: {
    painted: boolean
    reads: number
    readElements: HTMLCanvasElement[]
    onRead: ((count: number) => void) | undefined
    throwOnRead: boolean
    scratchCanvas: { width: number } | undefined
    createElementCalls: number
  },
  onCreateElement?: () => void,
) {
  return () => {
    state.createElementCalls++
    onCreateElement?.()
    const canvas = { width: 128 }
    state.scratchCanvas = canvas
    return {
      width: 0,
      height: 0,
      getContext: () => ({
        canvas,
        globalCompositeOperation: "source-over",
        drawImage(element: HTMLCanvasElement) {
          state.readElements.push(element)
        },
        getImageData() {
          state.reads++
          state.onRead?.(state.reads)
          if (state.throwOnRead) throw new Error("tainted canvas read")
          const data = new Uint8ClampedArray(64)
          if (state.painted) data[63] = 255
          return { data }
        },
      }),
    }
  }
}

async function fixture(options: FixtureOptions = {}) {
  const budget = options.budget ?? 1000
  const width = options.width ?? 4
  const height = options.height ?? 4
  const { flushRaf, rafCallbacks } = mockDomEnvironment(cleanup)
  const canceledFrames: number[] = []
  const origCancel = globalThis.cancelAnimationFrame
  replaceGlobal(cleanup, "cancelAnimationFrame", (handle: number) => {
    canceledFrames.push(handle)
    origCancel(handle)
  })
  const state = {
    painted: true,
    terminated: false,
    reads: 0,
    readElements: [] as HTMLCanvasElement[],
    onRead: undefined as ((count: number) => void) | undefined,
    throwOnRead: false,
    scratchCanvas: undefined as { width: number } | undefined,
    createElementCalls: 0,
    holdRebinds: false,
    heldRebinds: [] as DisplayServiceReply[],
  }
  const changes = new EventTarget()
  const doc = Object.assign(document, {
    addEventListener: changes.addEventListener.bind(changes),
    removeEventListener: changes.removeEventListener.bind(changes),
    createElement: makeScratch(state, options.onCreateElement),
  })
  const worker = {
    onerror: null as (() => void) | null,
    onmessage: null as ((e: MessageEvent<DisplayServiceReply>) => void) | null,
    postMessage(message: DisplayServiceRequest | ServiceBootstrap) {
      if (message.type === Message.shmPresent && message.requestId !== undefined) {
        const data = { type: Message.shmPresented, id: message.id, requestId: message.requestId }
        this.onmessage?.(new MessageEvent("message", { data }))
        return
      }
      if (message.type === Message.surfaceRebind) {
        const reply: DisplayServiceReply = {
          type: Message.surfaceRebound,
          id: message.id,
          requestId: message.requestId,
          ok: true,
          republished: true,
          retainedLost: false,
        }
        if (state.holdRebinds) state.heldRebinds.push(reply)
        else this.onmessage?.(new MessageEvent("message", { data: reply }))
        return
      }
      if (message.type === Message.open) {
        const data = { type: Message.gpuOpened, grant: message.grant, id: message.open.id }
        this.onmessage?.(new MessageEvent("message", { data }))
        return
      }
      if (message.type === Message.revoke) {
        const data = { type: Message.retired, grant: message.grant }
        this.onmessage?.(new MessageEvent("message", { data }))
        return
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
      state.terminated = true
    },
  }
  const owner = createDisplayOwner(() => {}, {
    commandBytes: 64,
    completionBytes: 64,
    worker: () => worker as unknown as Worker,
  })
  cleanup.push(() => owner.dispose())
  const canvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(1).canvas), {
    width,
    height,
    ownerDocument: doc,
    isConnected: true,
  })
  const surface = owner.display.createSurface(canvas)
  await surface.presentShm(makeShmFrame(width, height, DisplayPixelFormat.Xrgb8888))
  const openClient = async (): Promise<DisplayGpuClient> => {
    const { promise, resolve } = Promise.withResolvers<DisplayGpuClient>()
    const session = owner.display.createGraphicsSession(resolve)
    const launch = graphicsSessionOwner(session, owner.display).launch({
      pid: 1,
      generation: 1,
      signal: new AbortController().signal,
      active: () => true,
    })
    enrollGraphics(launch)
    cleanup.push(() => launch.connection.port.close())
    const open: GraphicsOpen = {
      type: GraphicsMessage.OPEN,
      id: 1,
      control: new SharedArrayBuffer(64),
      commands: new SharedArrayBuffer(128),
      replies: new SharedArrayBuffer(128),
      arena: new SharedArrayBuffer(gpuPayloadLayout.byteLength),
    }
    launch.connection.port.postMessage(open)
    return promise
  }
  return {
    owner,
    surface,
    canvas,
    flushRaf,
    rafCallbacks,
    canceledFrames,
    openClient,
    duringRead(fn: (count: number) => void) {
      state.onRead = fn
    },
    throwOnRead() {
      state.throwOnRead = true
    },
    fail() {
      worker.onerror?.()
    },
    clear() {
      state.painted = false
    },
    get terminated() {
      return state.terminated
    },
    get reads() {
      return state.reads
    },
    get readElements() {
      return state.readElements
    },
    get scratchWidth() {
      return state.scratchCanvas?.width
    },
    get createElementCalls() {
      return state.createElementCalls
    },
    holdRebinds(hold: boolean) {
      state.holdRebinds = hold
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
  f.canceledFrames.length = 0
  expect(f.terminated).toBe(false)
  f.flushRaf()
  expect(f.reads).toBeGreaterThan(0)
  expect(f.terminated).toBe(false)
  f.clear()
  f.flushRaf()
  await result
  expect(f.terminated).toBe(true)
  expect(f.canceledFrames).toHaveLength(0)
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
  const f = await fixture({ budget: -1 })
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
  f.canceledFrames.length = 0
  f.flushRaf()
  await result
  expect(f.reads).toBe(2)
  expect(f.rafCallbacks).toHaveLength(0)
  expect(f.canceledFrames).toHaveLength(0)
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

test("surface.dispose() before owner.dispose() still waits for the canvas to clear", async () => {
  const f = await fixture()
  f.surface.dispose()
  const result = f.owner.dispose()
  await new Promise<void>((r) => setImmediate(r))
  expect(f.terminated).toBe(false)
  expect(f.reads).toBeGreaterThan(0)
  f.clear()
  f.flushRaf()
  await result
  expect(f.terminated).toBe(true)
})

test("surface.dispose() inside a client abort listener during owner.dispose() still waits to clear", async () => {
  const f = await fixture()
  const client = await f.openClient()
  let aborted = false
  client.signal.addEventListener("abort", () => {
    aborted = true
    f.surface.dispose()
  })
  const result = f.owner.dispose()
  await new Promise<void>((r) => setImmediate(r))
  expect(aborted).toBe(true)
  expect(f.terminated).toBe(false)
  expect(f.reads).toBeGreaterThan(0)
  f.clear()
  f.flushRaf()
  await result
  expect(f.terminated).toBe(true)
})

test("reentrant stop on the first tile of a multi-tile canvas stops without scanning remaining tiles", async () => {
  const f = await fixture({ width: 256, height: 256 })
  f.clear()
  f.duringRead(() => f.hide())
  await f.owner.dispose()
  expect(f.reads).toBe(1)
  expect(f.scratchWidth).toBe(0)
  expect(f.terminated).toBe(true)
  expect(f.rafCallbacks).toHaveLength(0)
})

test("reentrant stop followed by a read throw on a multi-tile canvas never reallocates scratch", async () => {
  const f = await fixture({ width: 256, height: 256 })
  f.throwOnRead()
  f.duringRead(() => f.hide())
  await f.owner.dispose()
  expect(f.reads).toBe(1)
  expect(f.scratchWidth).toBe(0)
  expect(f.terminated).toBe(true)
  expect(f.rafCallbacks).toHaveLength(0)
})

test("observeClear skips scratch allocation when aborted or without requestAnimationFrame", async () => {
  const f = await fixture({ budget: -1 })
  const aborted = new AbortController()
  aborted.abort()
  let finished = 0
  const deadline = performance.timeOrigin + performance.now() + 1000
  observeClear([f.canvas], deadline, aborted.signal, () => finished++)
  expect(finished).toBe(1)
  expect(f.createElementCalls).toBe(0)

  replaceGlobal(cleanup, "requestAnimationFrame", undefined)
  observeClear([f.canvas], deadline, new AbortController().signal, () => finished++)
  expect(finished).toBe(2)
  expect(f.createElementCalls).toBe(0)
})

test("observeClear zeroes the scratch canvas on early exit after allocation", async () => {
  const controller = new AbortController()
  const f = await fixture({ budget: -1, onCreateElement: () => controller.abort() })
  let finished = 0
  const deadline = performance.timeOrigin + performance.now() + 1000
  observeClear([f.canvas], deadline, controller.signal, () => finished++)
  expect(finished).toBe(1)
  expect(f.createElementCalls).toBe(1)
  expect(f.scratchWidth).toBe(0)
})

test("isObservablePlaceholder distinguishes live, detached, and closed or hidden foreign canvases", () => {
  mockDomEnvironment(cleanup)
  const minimal = mockHtmlCanvas(createVisibleOffscreen(1).canvas)
  expect(isObservablePlaceholder(minimal)).toBe(true)

  const detached = Object.assign(mockHtmlCanvas(createVisibleOffscreen(2).canvas), {
    isConnected: false,
  })
  expect(isObservablePlaceholder(detached)).toBe(false)

  const foreignView = { closed: false }
  const foreignDoc = {
    defaultView: foreignView,
    hidden: false,
    visibilityState: "visible" as DocumentVisibilityState,
  }
  const foreignCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(3).canvas), {
    isConnected: true,
    ownerDocument: foreignDoc as unknown as Document,
  })
  expect(isObservablePlaceholder(foreignCanvas)).toBe(true)

  foreignDoc.hidden = true
  expect(isObservablePlaceholder(foreignCanvas)).toBe(false)
  foreignDoc.hidden = false
  foreignDoc.visibilityState = "hidden"
  expect(isObservablePlaceholder(foreignCanvas)).toBe(false)
  foreignDoc.visibilityState = "visible"
  foreignView.closed = true
  expect(isObservablePlaceholder(foreignCanvas)).toBe(false)
  foreignDoc.defaultView = null as unknown as typeof foreignView
  expect(isObservablePlaceholder(foreignCanvas)).toBe(false)
})

test("detached previousElement after rebindSink is skipped without stalling owner.dispose()", async () => {
  const f = await fixture()
  const replacement = Object.assign(mockHtmlCanvas(createVisibleOffscreen(2).canvas), {
    width: 4,
    height: 4,
    isConnected: true,
  })
  await f.surface.rebindSink(replacement)
  Object.assign(f.canvas, { isConnected: false })
  Object.assign(replacement, { isConnected: false })

  await f.owner.dispose()
  expect(f.reads).toBe(0)
  expect(f.terminated).toBe(true)
})

function makeForeignPopupCanvas(id: number) {
  const foreignView = { closed: false }
  const foreignDoc = {
    defaultView: foreignView,
    hidden: false,
    visibilityState: "visible" as DocumentVisibilityState,
  }
  const foreignCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(id).canvas), {
    width: 4,
    height: 4,
    isConnected: true,
    ownerDocument: foreignDoc as unknown as Document,
  })
  return { foreignView, foreignDoc, foreignCanvas }
}

test("rebindSink updates observed placeholder to owned.element and observes open foreign document", async () => {
  const f = await fixture()
  const { foreignCanvas } = makeForeignPopupCanvas(2)
  await f.surface.rebindSink(foreignCanvas)
  Object.assign(f.canvas, { isConnected: false })

  const disposing = f.owner.dispose()
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.terminated).toBe(false)
  expect(f.readElements).toEqual([foreignCanvas])

  f.clear()
  f.flushRaf()
  await disposing
  expect(f.terminated).toBe(true)
})

test("closing or hiding a secondary popup mid-observeClear drops it on the next drainCleared tick", async () => {
  const f = await fixture()
  const { foreignView, foreignCanvas } = makeForeignPopupCanvas(2)
  await f.surface.rebindSink(foreignCanvas)
  Object.assign(f.canvas, { isConnected: false })

  const disposing = f.owner.dispose()
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.terminated).toBe(false)
  const readsBeforeClose = f.reads
  expect(readsBeforeClose).toBe(1)

  // Popup closes mid-poll while pixels are still reported opaque.
  foreignView.closed = true
  f.flushRaf()
  await disposing
  expect(f.terminated).toBe(true)
  expect(f.reads).toBe(readsBeforeClose)
})

test("owner.dispose() during in-flight rebindSink keeps pendingSinks observable in collectPlaceholders", async () => {
  const f = await fixture()
  f.holdRebinds(true)
  const pendingCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(2).canvas), {
    width: 4,
    height: 4,
    isConnected: true,
  })
  const pendingRebind = f.surface.rebindSink(pendingCanvas)
  Object.assign(f.canvas, { isConnected: false })

  const disposing = f.owner.dispose()
  await expect(pendingRebind).rejects.toThrow("Display disposed")
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.terminated).toBe(false)
  expect(f.readElements).toEqual([pendingCanvas])

  f.clear()
  f.flushRaf()
  await disposing
  expect(f.terminated).toBe(true)
})
