import { afterEach, expect, test } from "bun:test"
import { createDisplayOwner, type DisplaySinkRebindResult } from "../browser/display/owner.js"
import { DisplayPixelFormat, SurfaceFlag } from "../browser/display/protocol.js"
import { readSurfaceInfo } from "../browser/display/surface-info.js"
import { readElementMetrics, SurfaceObservers } from "../browser/display/surface-observers.js"
import {
  ServiceMessageType,
  type DisplayServiceReply,
  type DisplayServiceRequest,
  type ServiceBootstrap,
} from "../browser/display/service-protocol.js"
import { DisplaySurfaces } from "../browser/display/surfaces.js"
import { ShmPresenter } from "../browser/display/shm-presenter.js"
import { GpuSurfaces } from "../browser/gpu/surfaces.js"
import { PresentMode } from "../browser/gpu/protocol.js"
import {
  createInProcessDisplayWorker,
  createMockWebGl2Factory,
  createVisibleOffscreen,
  makeShmFrame,
  mockDomEnvironment,
  mockHtmlCanvas,
  replaceGlobal,
  type ExtractedMockBitmap,
} from "./fixtures/display/mock-display.js"
import { drain, handle, rig as coreRig } from "./fixtures/gpu/core-fixture.js"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

interface MockResizeObserverRecord {
  readonly observed: Element[]
  readonly unobserved: Element[]
  disconnected: boolean
  readonly trigger: () => void
}

function createResizeObserverMock() {
  const instances: MockResizeObserverRecord[] = []
  class MockResizeObserver {
    readonly #record: MockResizeObserverRecord
    constructor(callback: ResizeObserverCallback) {
      this.#record = {
        observed: [],
        unobserved: [],
        disconnected: false,
        trigger: () => callback([], this as unknown as ResizeObserver),
      }
      instances.push(this.#record)
    }
    observe(target: Element) {
      this.#record.observed.push(target)
    }
    unobserve(target: Element) {
      this.#record.unobserved.push(target)
    }
    disconnect() {
      this.#record.disconnected = true
    }
  }
  return { Ctor: MockResizeObserver as unknown as typeof ResizeObserver, instances }
}

function createMockDocumentRealm(
  options: {
    readonly dpr?: number
    readonly focused?: boolean
    readonly visibilityState?: DocumentVisibilityState
    readonly closed?: boolean
    readonly withResizeObserver?: boolean
  } = {},
) {
  const windowTarget = new EventTarget()
  const docTarget = new EventTarget()
  const windowListeners = new Map<string, number>()
  const docListeners = new Map<string, number>()
  const observerMock = options.withResizeObserver ? createResizeObserverMock() : undefined
  let closed = options.closed ?? false
  let focused = options.focused ?? true
  let dpr = options.dpr ?? 1
  let visibilityState: DocumentVisibilityState = options.visibilityState ?? "visible"

  const view = {
    get closed() {
      return closed
    },
    get devicePixelRatio() {
      return dpr
    },
    ...(observerMock ? { ResizeObserver: observerMock.Ctor } : {}),
    addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      opts?: boolean | AddEventListenerOptions,
    ) {
      windowListeners.set(type, (windowListeners.get(type) ?? 0) + 1)
      windowTarget.addEventListener(type, listener, opts)
    },
    removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      opts?: boolean | EventListenerOptions,
    ) {
      const next = Math.max(0, (windowListeners.get(type) ?? 0) - 1)
      windowListeners.set(type, next)
      windowTarget.removeEventListener(type, listener, opts)
    },
    dispatchEvent: (event: Event) => windowTarget.dispatchEvent(event),
  }

  let defaultView: typeof view | null = view
  const doc = {
    get defaultView() {
      return defaultView
    },
    get visibilityState() {
      return visibilityState
    },
    get hidden() {
      return visibilityState === "hidden"
    },
    hasFocus: () => focused,
    addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      opts?: boolean | AddEventListenerOptions,
    ) {
      docListeners.set(type, (docListeners.get(type) ?? 0) + 1)
      docTarget.addEventListener(type, listener, opts)
    },
    removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      opts?: boolean | EventListenerOptions,
    ) {
      const next = Math.max(0, (docListeners.get(type) ?? 0) - 1)
      docListeners.set(type, next)
      docTarget.removeEventListener(type, listener, opts)
    },
    dispatchEvent: (event: Event) => docTarget.dispatchEvent(event),
  }

  return {
    doc: doc as unknown as Document,
    view,
    observerInstances: observerMock?.instances ?? [],
    windowListeners,
    docListeners,
    setClosed: (value: boolean) => {
      closed = value
    },
    setDefaultViewNull: () => {
      defaultView = null
    },
    setFocused: (value: boolean) => {
      focused = value
    },
    setDpr: (value: number) => {
      dpr = value
    },
    setVisibility: (value: DocumentVisibilityState) => {
      visibilityState = value
    },
    fireWindow: (type: string) => windowTarget.dispatchEvent(new Event(type)),
    fireDoc: (type: string) => docTarget.dispatchEvent(new Event(type)),
  }
}

function readInfoCells(info: SharedArrayBuffer) {
  const output = new ArrayBuffer(16)
  const view = new DataView(output)
  expect(readSurfaceInfo(new Int32Array(info), view)).toBe(0)
  return {
    width: view.getUint32(0, true),
    height: view.getUint32(4, true),
    scale: view.getUint32(8, true),
    flags: view.getUint32(12, true),
  }
}

function createBitmapStub(width: number, height: number) {
  const bitmap = {
    width,
    height,
    closed: false,
    close() {
      bitmap.closed = true
    },
  }
  return bitmap as unknown as ImageBitmap & { width: number; height: number; closed: boolean }
}

function setupRebindRig(options: { readonly pixelMemoryLimit?: number } = {}) {
  const dom = mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const events: string[] = []
  const bridge = createInProcessDisplayWorker(
    {
      createScratchCanvas: glMock.createCanvas,
      pixelMemoryLimit: options.pixelMemoryLimit,
    },
    events,
  )
  const owner = createDisplayOwner(() => {}, { worker: () => bridge.worker })
  cleanups.push(() => owner.dispose())
  return { dom, glMock, events, bridge, owner }
}

test("local surface rebindSink swaps element without waking the display worker or transferring", async () => {
  mockDomEnvironment(cleanups)
  let workersCreated = 0
  const owner = createDisplayOwner(() => {}, {
    worker: () => {
      workersCreated++
      throw new Error("worker should not be created")
    },
  })
  cleanups.push(() => owner.dispose())

  let transfersA = 0
  let transfersB = 0
  const canvasA = Object.assign(mockHtmlCanvas(createVisibleOffscreen(1).canvas), {
    width: 100,
    height: 80,
    transferControlToOffscreen() {
      transfersA++
      return createVisibleOffscreen(1).canvas
    },
  })
  const foreign = createMockDocumentRealm({ dpr: 2, focused: false, visibilityState: "visible" })
  const canvasB = Object.assign(mockHtmlCanvas(createVisibleOffscreen(2).canvas), {
    width: 240,
    height: 160,
    ownerDocument: foreign.doc,
    transferControlToOffscreen() {
      transfersB++
      return createVisibleOffscreen(2).canvas
    },
  })

  const surface = owner.display.createSurface(canvasA)
  const grant = owner.display.grant({ surfaces: [surface], gpu: false })
  const info = grant.connection.surfaces[0]!.info
  expect(readInfoCells(info)).toMatchObject({ width: 100, height: 80 })

  const result = await surface.rebindSink(canvasB)
  expect(result).toEqual({ republished: false, retainedLost: false })
  expect(workersCreated).toBe(0)
  expect(transfersA).toBe(0)
  expect(transfersB).toBe(0)
  expect(readInfoCells(info)).toEqual({
    width: 240,
    height: 160,
    scale: 2000,
    flags: SurfaceFlag.visible,
  })
  grant.dispose()
})

test("transferred rebind on blank or unmapped surface skips republish and does not mark visible clear", async () => {
  const { owner, bridge } = setupRebindRig()
  const v1 = createVisibleOffscreen(1)
  const v2 = createVisibleOffscreen(2)
  const surface = owner.display.createSurface(mockHtmlCanvas(v1.canvas))

  // Transfer surface via presentShm, then unmap so surface is transferred but has no retained image.
  await surface.presentShm(makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888))
  surface.unmap()
  expect(bridge.service()!.surfaces.consumeVisibleClear()).toBe(true)

  const resUnmapped = await surface.rebindSink(mockHtmlCanvas(v2.canvas))
  expect(resUnmapped).toEqual({ republished: false, retainedLost: false })
  expect(v1.transferToImageBitmapCalls()).toBe(0)
  expect(v2.transfers).toHaveLength(0)
  expect(bridge.service()!.surfaces.consumeVisibleClear()).toBe(false)

  // Blank transferred surface (attached directly via DisplaySurfaces) also skips clear flag.
  const direct = new DisplaySurfaces()
  const b1 = createVisibleOffscreen(10)
  const b2 = createVisibleOffscreen(11)
  direct.register(1)
  direct.attach([{ id: 1, canvas: b1.canvas }])
  expect(direct.rebindSink(1, b2.canvas)).toEqual({
    ok: true,
    republished: false,
    retainedLost: false,
  })
  expect(b1.transfers).toHaveLength(0)
  expect(direct.consumeVisibleClear()).toBe(false)
  direct.disposeAll()
})

test("transferred SHM rebind moves bitmap zero-copy, clears old sink, preserves partial damage and memory accounting", async () => {
  const { owner, bridge } = setupRebindRig()
  const v1 = createVisibleOffscreen(1)
  const v2 = createVisibleOffscreen(2)
  const surface = owner.display.createSurface(mockHtmlCanvas(v1.canvas))

  await surface.presentShm(makeShmFrame(16, 12, DisplayPixelFormat.Xrgb8888, [10, 20, 30, 255]))
  // Stationary path never invokes transferToImageBitmap on the visible canvas.
  expect(v1.transferToImageBitmapCalls()).toBe(0)
  const before = bridge.service()!.snapshot()
  expect(before.visiblePixelBytes).toBe(16 * 12 * 4)

  const result = await surface.rebindSink(mockHtmlCanvas(v2.canvas))
  expect(result).toEqual({ republished: true, retainedLost: false })
  expect(v1.transferToImageBitmapCalls()).toBe(1)
  expect(v1.transfers.at(-1)).toBeNull()
  expect(v2.dimensions()).toEqual({ width: 16, height: 12 })
  expect(v2.transfers).toHaveLength(1)
  const installed = v2.transfers[0] as unknown as ExtractedMockBitmap
  expect(installed.sourceId).toBe(1)

  const after = bridge.service()!.snapshot()
  expect(after.visiblePixelBytes).toBe(before.visiblePixelBytes)
  expect(after.pixelMemoryBytes).toBe(before.pixelMemoryBytes)
  expect(after.shmDraws).toBe(before.shmDraws)

  // Partial damage and packedRects continue working on the retained SHM base without full-refresh-required.
  await surface.presentShm(
    makeShmFrame(16, 12, DisplayPixelFormat.Xrgb8888, [99, 88, 77, 255], {
      damage: [{ x: 2, y: 2, width: 4, height: 4 }],
    }),
  )
  await surface.presentShm({
    width: 16,
    height: 12,
    format: DisplayPixelFormat.Xrgb8888,
    pixels: new Uint8Array(4 * 4 * 4).buffer,
    packedRects: [{ x: 4, y: 4, width: 4, height: 4, stride: 16, byteOffset: 0 }],
  })
  expect(v2.transfers).toHaveLength(3)
  expect(v2.transferToImageBitmapCalls()).toBe(0)
})

test("transferred GPU surface rebind preserves Presenter, FIFO/mailbox FrameSlot tickets, resizeGeneration, and device.lost", async () => {
  const gpuBitmaps: ReturnType<typeof createBitmapStub>[] = []
  class FakeGpuContext {
    configure() {}
    unconfigure() {}
    getCurrentTexture() {
      return {}
    }
  }
  class FakeGpuDevice {
    readonly loss = Promise.withResolvers<void>()
    readonly lost = this.loss.promise
    readonly queue = { submit() {} }
    pushErrorScope() {}
    popErrorScope() {
      return Promise.resolve(null)
    }
    createTexture() {
      return { destroy() {} }
    }
    createCommandEncoder() {
      return { copyTextureToTexture() {}, finish: () => ({}) }
    }
  }
  class FakePrivateOffscreen {
    getContext() {
      return new FakeGpuContext()
    }
    transferToImageBitmap() {
      const bitmap = createBitmapStub(32, 24)
      gpuBitmaps.push(bitmap)
      return bitmap
    }
  }
  replaceGlobal(cleanups, "GPUDevice", FakeGpuDevice)
  replaceGlobal(cleanups, "GPUCanvasContext", FakeGpuContext)
  replaceGlobal(cleanups, "OffscreenCanvas", FakePrivateOffscreen)

  const display = new DisplaySurfaces()
  const vA = createVisibleOffscreen(1)
  const vB = createVisibleOffscreen(2)
  const vC = createVisibleOffscreen(3)
  display.register(1)
  display.attach([{ id: 1, canvas: vA.canvas }])

  const gpu = new GpuSurfaces(display.presentationTarget())
  const { connection, replies } = coreRig({ root: {} })
  const surfaceConn = gpu.connection([], connection.completions)
  cleanups.push(() => {
    surfaceConn.dispose()
    display.disposeAll()
  })

  const bindKey = { grant: 1, connection: 1, id: 1, binding: 10, resizeGeneration: 1, requestId: 1 }
  let boundOk = false
  surfaceConn.binding({ ...bindKey, type: ServiceMessageType.gpuBind }, (ok) => {
    boundOk = ok
  })
  expect(boundOk).toBe(true)

  const device = new FakeGpuDevice()
  const ref = surfaceConn.create(10, "", handle(10))
  surfaceConn.configure(ref, {
    device,
    width: 32,
    height: 24,
    format: "bgra8unorm",
    usage: 2,
    alphaMode: "opaque",
    viewFormats: [],
    presentMode: PresentMode.fifo,
  })

  // Frame 1 on sink A.
  surfaceConn.acquire(ref)
  const ticket1 = surfaceConn.present(ref).ticket
  let commit1 = false
  surfaceConn.binding(
    { ...bindKey, requestId: 2, type: ServiceMessageType.gpuCommit, ticket: ticket1 },
    (ok) => {
      commit1 = ok
    },
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  display.tick()
  expect(commit1).toBe(true)
  expect(vA.transfers).toHaveLength(1)
  expect(vA.transferToImageBitmapCalls()).toBe(0)

  // Stage Frame 2 before rebind, then rebind A -> B before committing Frame 2.
  surfaceConn.acquire(ref)
  const ticket2 = surfaceConn.present(ref).ticket
  expect(display.rebindSink(1, vB.canvas)).toEqual({
    ok: true,
    republished: true,
    retainedLost: false,
  })
  expect(vA.transfers.at(-1)).toBeNull()
  expect(vB.transfers).toHaveLength(1)

  // Commit staged FIFO Frame 2 after rebind; tick publishes directly to vB.
  let commit2 = false
  surfaceConn.binding(
    { ...bindKey, requestId: 3, type: ServiceMessageType.gpuCommit, ticket: ticket2 },
    (ok) => {
      commit2 = ok
    },
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  display.tick()
  expect(commit2).toBe(true)
  expect(vB.transfers).toHaveLength(2)

  // Stale resizeGeneration is still rejected after rebind; next generation rebind succeeds.
  let staleCommit = true
  surfaceConn.binding(
    {
      ...bindKey,
      resizeGeneration: 99,
      requestId: 4,
      type: ServiceMessageType.gpuCommit,
      ticket: 9,
    },
    (ok) => {
      staleCommit = ok
    },
  )
  expect(staleCommit).toBe(false)

  // Switch to mailbox on next generation and test pending mailbox ticket across B -> C rebind.
  surfaceConn.unconfigure(ref)
  let unbindOk = false
  surfaceConn.binding({ ...bindKey, requestId: 5, type: ServiceMessageType.gpuUnbind }, (ok) => {
    unbindOk = ok
  })
  expect(unbindOk).toBe(true)
  const nextKey = { ...bindKey, binding: 11, resizeGeneration: 2, requestId: 6 }
  let rebindGenOk = false
  surfaceConn.binding({ ...nextKey, type: ServiceMessageType.gpuBind }, (ok) => {
    rebindGenOk = ok
  })
  expect(rebindGenOk).toBe(true)
  const ref2 = surfaceConn.create(11, "", handle(11))
  surfaceConn.configure(ref2, {
    device,
    width: 32,
    height: 24,
    format: "bgra8unorm",
    usage: 2,
    alphaMode: "opaque",
    viewFormats: [],
    presentMode: PresentMode.mailbox,
  })
  surfaceConn.acquire(ref2)
  const mailboxTicket = surfaceConn.present(ref2).ticket
  expect(display.rebindSink(1, vC.canvas)).toEqual({
    ok: true,
    republished: true,
    retainedLost: false,
  })
  let mailboxCommitted = false
  surfaceConn.binding(
    { ...nextKey, requestId: 7, type: ServiceMessageType.gpuCommit, ticket: mailboxTicket },
    (ok) => {
      mailboxCommitted = ok
    },
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  display.tick()
  expect(mailboxCommitted).toBe(true)
  expect(vC.transfers).toHaveLength(2)

  // device.lost still propagates surface-lost after rebinds.
  drain(replies)
  device.loss.resolve()
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(drain(replies).length).toBeGreaterThan(0)
  expect(surfaceConn.acquire(ref2)).toMatchObject({ texture: null })
})

test("SHM reexport fallback respects version match, unlatched staged revisions, GPU takeover, context loss, and memory limits", () => {
  const glMock = createMockWebGl2Factory()
  const surfaces = new DisplaySurfaces({ createScratchCanvas: glMock.createCanvas })
  cleanups.push(() => surfaces.disposeAll())

  // 1. Reexport fires when transferToImageBitmap throws on an active SHM surface.
  const v1 = createVisibleOffscreen(1, {
    onTransferToImageBitmap() {
      throw new Error("extract failed")
    },
  })
  const v2 = createVisibleOffscreen(2, {
    onTransferToImageBitmap() {
      throw new Error("extract failed")
    },
  })
  surfaces.register(1)
  surfaces.attach([{ id: 1, canvas: v1.canvas }])
  surfaces.presentShm(1, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888))
  expect(surfaces.rebindSink(1, v2.canvas)).toEqual({
    ok: true,
    republished: true,
    retainedLost: false,
  })
  expect(v2.transfers).toHaveLength(1)

  // 2. Unlatched staged revision blocks SHM reexport so staged pixels never leak before latch.
  surfaces.stageShmRevision(1, 1, [
    { id: 1, frame: makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [0xee, 0, 0, 0xff]) },
  ])
  const v3 = createVisibleOffscreen(3, {
    onTransferToImageBitmap() {
      throw new Error("extract failed")
    },
  })
  expect(surfaces.rebindSink(1, v3.canvas)).toEqual({
    ok: true,
    republished: false,
    retainedLost: true,
  })
  expect(surfaces.get(1)!.retained).toBe(false)
  expect(surfaces.get(1)!.visibleBytes).toBe(0)

  // Latch installs the staged revision onto v3 and restores shmTextureVersion.
  surfaces.latchRevision(1, 1)
  expect(surfaces.get(1)!.shmTextureVersion).toBeGreaterThan(0)

  // 3. Throwing presentBitmap preserves SHM base and shmTextureVersion.
  let failGpuInstall = false
  const v3Guarded = createVisibleOffscreen(4, {
    onTransfer(bitmap) {
      if (bitmap !== null && failGpuInstall) throw new Error("gpu install boom")
    },
    onTransferToImageBitmap() {
      throw new Error("extract failed")
    },
  })
  expect(surfaces.rebindSink(1, v3Guarded.canvas)).toEqual({
    ok: true,
    republished: true,
    retainedLost: false,
  })
  failGpuInstall = true
  const versionBeforeGpu = surfaces.get(1)!.shmTextureVersion
  expect(versionBeforeGpu).toBeGreaterThan(0)
  const failingBitmap = createBitmapStub(8, 8)
  expect(() => surfaces.presentBitmap(1, failingBitmap, 8, 8)).toThrow("gpu install boom")
  expect(surfaces.get(1)!.shmTextureVersion).toBe(versionBeforeGpu)
  expect(surfaces.snapshot().shmTexturesLive).toBe(1)

  // Successful presentBitmap zeroes shmTextureVersion and releases SHM texture so reexport cannot leak stale SHM.
  failGpuInstall = false
  surfaces.presentBitmap(1, createBitmapStub(8, 8), 8, 8)
  expect(surfaces.get(1)!.shmTextureVersion).toBe(0)
  expect(surfaces.snapshot().shmTexturesLive).toBe(0)
  const v4 = createVisibleOffscreen(5)
  expect(surfaces.rebindSink(1, v4.canvas)).toEqual({
    ok: true,
    republished: false,
    retainedLost: true,
  })

  // 4. WebGL2 context loss causes reexport to return null cleanly without throwing.
  surfaces.presentShm(1, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888))
  const v5 = createVisibleOffscreen(6, {
    onTransferToImageBitmap() {
      throw new Error("extract failed")
    },
  })
  expect(surfaces.rebindSink(1, v5.canvas)).toEqual({
    ok: true,
    republished: true,
    retainedLost: false,
  })
  glMock.setContextLost(true)
  const v6 = createVisibleOffscreen(7)
  expect(surfaces.rebindSink(1, v6.canvas)).toEqual({
    ok: true,
    republished: false,
    retainedLost: true,
  })
  expect(surfaces.snapshot().shmTexturesLive).toBe(0)
})

test("ShmPresenter.reexport catches pixel-memory limit and rolls back #resizeScratch reservation on dimension throw", () => {
  let memoryUsed = 0
  let limit = 1024
  let throwResize = false
  const glMock = createMockWebGl2Factory()
  const presenter = new ShmPresenter({
    memory: {
      get used() {
        return memoryUsed
      },
      get limit() {
        return limit
      },
      reserve(bytes) {
        if (memoryUsed + bytes > limit) throw new RangeError("Display pixel memory limit")
        memoryUsed += bytes
      },
      release(bytes) {
        memoryUsed = Math.max(0, memoryUsed - bytes)
      },
    },
    createCanvas(width, height) {
      const inner = glMock.createCanvas(width, height)
      return {
        get width() {
          return inner.width
        },
        set width(value: number) {
          if (throwResize) throw new Error("resize failed")
          inner.width = value
        },
        get height() {
          return inner.height
        },
        set height(value: number) {
          if (throwResize) throw new Error("resize failed")
          inner.height = value
        },
        getContext: (kind: string, opts?: unknown) =>
          (inner as unknown as { getContext(k: string, o?: unknown): unknown }).getContext(
            kind,
            opts,
          ),
        transferToImageBitmap: () => inner.transferToImageBitmap(),
      } as unknown as OffscreenCanvas
    },
  })
  cleanups.push(() => presenter.dispose())

  // Render 8x8 (256B texture + 256B scratch) then render 4x4 on surface 2 (64B texture, scratch shrinks to 64B).
  presenter.render(1, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888)).close()
  presenter.render(2, makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888)).close()
  const usedBeforeLimit = memoryUsed

  // Pixel memory limit exceeded when scratch tries to grow back from 4x4 (64B) to 8x8 (256B).
  limit = usedBeforeLimit + 100
  expect(presenter.reexport(1, 8, 8)).toBeNull()
  expect(memoryUsed).toBe(usedBeforeLimit)

  // Dimension setter throwing inside #resizeScratch releases its reserved growth cleanly.
  limit = 4096
  throwResize = true
  expect(presenter.reexport(1, 8, 8)).toBeNull()
  expect(memoryUsed).toBe(usedBeforeLimit)
  expect(presenter.scratchBytes).toBe(64)
})

test("Step 5/6 rollback handles un-detached bitmap restore, detached SHM fallback, monotonic oldContextEmptied, and unrecoverable zeroing", () => {
  const glMock = createMockWebGl2Factory()
  const surfaces = new DisplaySurfaces({ createScratchCanvas: glMock.createCanvas })
  cleanups.push(() => surfaces.disposeAll())

  // Case A: Un-detached bitmap restores to oldContext on throw.
  const v1 = createVisibleOffscreen(1)
  surfaces.register(1)
  surfaces.attach([{ id: 1, canvas: v1.canvas }])
  surfaces.presentBitmap(1, createBitmapStub(8, 8), 8, 8)
  const failingNew = createVisibleOffscreen(2, {
    onTransfer() {
      throw new Error("dest install failed")
    },
  })
  expect(surfaces.rebindSink(1, failingNew.canvas)).toEqual({
    ok: false,
    republished: false,
    retainedLost: false,
    message: "dest install failed",
  })
  expect(surfaces.get(1)!.canvas).toBe(v1.canvas)
  expect(surfaces.get(1)!.retained).toBe(true)
  expect(surfaces.get(1)!.visibleBytes).toBe(8 * 8 * 4)
  expect(v1.transfers).toHaveLength(2)

  // Case B: Detached bitmap (width=0 on throw) on GPU surface with no SHM reexport zeroes retained & visibleBytes.
  const detachingNew = createVisibleOffscreen(3, {
    onTransfer(bitmap) {
      if (bitmap) {
        ;(bitmap as unknown as { width: number; height: number }).width = 0
        ;(bitmap as unknown as { width: number; height: number }).height = 0
      }
      throw new Error("detached boom")
    },
  })
  expect(surfaces.rebindSink(1, detachingNew.canvas)).toEqual({
    ok: false,
    republished: false,
    retainedLost: false,
    message: "detached boom",
  })
  expect(surfaces.get(1)!.retained).toBe(false)
  expect(surfaces.get(1)!.width).toBe(0)
  expect(surfaces.get(1)!.height).toBe(0)
  expect(surfaces.get(1)!.visibleBytes).toBe(0)
  expect(surfaces.consumeVisibleClear()).toBe(true)
  // Retry rebind sees blank surface rather than falsely reporting republished transparent black.
  const vAfterZero = createVisibleOffscreen(4)
  expect(surfaces.rebindSink(1, vAfterZero.canvas)).toEqual({
    ok: true,
    republished: false,
    retainedLost: false,
  })

  // Case C: Detached bitmap on SHM surface restores via SHM reexport.
  surfaces.presentShm(1, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888))
  expect(surfaces.rebindSink(1, detachingNew.canvas)).toEqual({
    ok: false,
    republished: false,
    retainedLost: false,
    message: "detached boom",
  })
  expect(surfaces.get(1)!.retained).toBe(true)
  expect(surfaces.get(1)!.visibleBytes).toBe(8 * 8 * 4)

  // Case D (REVIEW-R2 Note 1.1): 0x0 bitmap from transferToImageBitmap falls back to SHM reexport,
  // keeping oldContextEmptied monotonic so a failed install + failed restore still zeroes retained state!
  let failOldRestore = false
  const vZeroExtract = createVisibleOffscreen(5, {
    onTransfer(bitmap) {
      if (bitmap !== null && failOldRestore) throw new Error("old restore failed")
    },
    onTransferToImageBitmap() {
      return createBitmapStub(0, 0)
    },
  })
  surfaces.register(2)
  surfaces.attach([{ id: 2, canvas: vZeroExtract.canvas }])
  surfaces.presentShm(2, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888))
  failOldRestore = true
  expect(surfaces.rebindSink(2, detachingNew.canvas)).toEqual({
    ok: false,
    republished: false,
    retainedLost: false,
    message: "detached boom",
  })
  expect(surfaces.get(2)!.retained).toBe(false)
  expect(surfaces.get(2)!.visibleBytes).toBe(0)
  expect(vZeroExtract.transfers.at(-1)).toBeNull()
})

test("Step 6 catch and Steps 4-6 guard against reentrant dispose() and unmap(), and #installBitmap preserves dimensions on throw", () => {
  const glMock = createMockWebGl2Factory()
  const surfaces = new DisplaySurfaces({ createScratchCanvas: glMock.createCanvas })
  cleanups.push(() => surfaces.disposeAll())

  // #installBitmap leaves width/height untouched when transferFromImageBitmap throws.
  let throwOnInstall = false
  const vDims = createVisibleOffscreen(1, {
    onTransfer(bitmap) {
      if (bitmap !== null && throwOnInstall) throw new Error("install failed")
    },
  })
  surfaces.register(1)
  surfaces.attach([{ id: 1, canvas: vDims.canvas }])
  surfaces.presentBitmap(1, createBitmapStub(8, 6), 8, 6)
  expect(surfaces.get(1)!.width).toBe(8)
  expect(surfaces.get(1)!.height).toBe(6)
  throwOnInstall = true
  expect(() => surfaces.presentBitmap(1, createBitmapStub(16, 12), 16, 12)).toThrow(
    "install failed",
  )
  expect(surfaces.get(1)!.width).toBe(8)
  expect(surfaces.get(1)!.height).toBe(6)
  throwOnInstall = false

  // Reentrant dispose inside Step 6 throwing transferFromImageBitmap does NOT repaint oldContext (REVIEW-R2 Note 1.2).
  const v2 = createVisibleOffscreen(2)
  surfaces.register(2)
  surfaces.attach([{ id: 2, canvas: v2.canvas }])
  surfaces.presentBitmap(2, createBitmapStub(8, 8), 8, 8)
  const transfersBefore = v2.transfers.length
  const disposeOnThrow = createVisibleOffscreen(3, {
    onTransfer() {
      surfaces.dispose(2)
      throw new Error("reentrant dispose throw")
    },
  })
  expect(surfaces.rebindSink(2, disposeOnThrow.canvas)).toEqual({
    ok: false,
    republished: false,
    retainedLost: false,
    message: "reentrant dispose throw",
  })
  // Only the cleanup null clear should have been sent to v2, never a rollback bitmap repaint.
  expect(v2.transfers.slice(transfersBefore)).toEqual([null])

  // Reentrant unmap inside Step 6 throwing transferFromImageBitmap also does NOT repaint oldContext.
  const v3 = createVisibleOffscreen(4)
  surfaces.register(3)
  surfaces.attach([{ id: 3, canvas: v3.canvas }])
  surfaces.presentBitmap(3, createBitmapStub(8, 8), 8, 8)
  const unmapOnThrow = createVisibleOffscreen(5, {
    onTransfer() {
      surfaces.unmap(3)
      throw new Error("reentrant unmap throw")
    },
  })
  const transfersBeforeUnmap = v3.transfers.length
  expect(surfaces.rebindSink(3, unmapOnThrow.canvas)).toEqual({
    ok: false,
    republished: false,
    retainedLost: false,
    message: "reentrant unmap throw",
  })
  expect(v3.transfers.slice(transfersBeforeUnmap)).toEqual([null])
  expect(surfaces.get(3)!.retained).toBe(false)

  // Reentrant unmap inside Step 6 non-throwing transferFromImageBitmap clears newContext and swaps cleanly.
  surfaces.presentBitmap(3, createBitmapStub(8, 8), 8, 8)
  const unmapOnSuccess = createVisibleOffscreen(6, {
    onTransfer(bitmap) {
      if (bitmap !== null) surfaces.unmap(3)
    },
  })
  expect(surfaces.rebindSink(3, unmapOnSuccess.canvas)).toEqual({
    ok: true,
    republished: false,
    retainedLost: false,
  })
  expect(surfaces.get(3)!.canvas).toBe(unmapOnSuccess.canvas)
  expect(surfaces.get(3)!.retained).toBe(false)
  expect(unmapOnSuccess.transfers.at(-1)).toBeNull()

  // Reentrant dispose during getContext("bitmaprenderer") and during Step 4 resize.
  const v4 = createVisibleOffscreen(7)
  surfaces.register(4)
  surfaces.attach([{ id: 4, canvas: v4.canvas }])
  surfaces.presentBitmap(4, createBitmapStub(8, 8), 8, 8)
  const disposeInGetContext = createVisibleOffscreen(8, {
    onGetContext(kind) {
      if (kind === "bitmaprenderer") surfaces.dispose(4)
      return undefined
    },
  })
  expect(surfaces.rebindSink(4, disposeInGetContext.canvas).ok).toBe(false)

  const v5 = createVisibleOffscreen(9)
  surfaces.register(5)
  surfaces.attach([{ id: 5, canvas: v5.canvas }])
  surfaces.presentBitmap(5, createBitmapStub(8, 8), 8, 8)
  const disposeInResize = createVisibleOffscreen(10, {
    onResize() {
      surfaces.dispose(5)
    },
  })
  expect(surfaces.rebindSink(5, disposeInResize.canvas).ok).toBe(false)
})

test("rebindSink rejects invalid, duplicate, dead-window, and cross-realm cases asynchronously without transferring", async () => {
  const { owner } = setupRebindRig()
  const v1 = createVisibleOffscreen(1)
  const canvas1 = mockHtmlCanvas(v1.canvas)
  const surface1 = owner.display.createSurface(canvas1)
  await surface1.presentShm(makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888))

  // Helper verifying async rejection (never synchronous throw).
  const assertAsyncReject = async (input: unknown, pattern: string | RegExp) => {
    let promise: Promise<DisplaySinkRebindResult>
    expect(() => {
      promise = surface1.rebindSink(input as HTMLCanvasElement)
    }).not.toThrow()
    await expect(promise!).rejects.toThrow(pattern)
  }

  await assertAsyncReject(null, "canvas element")
  await assertAsyncReject(undefined, "canvas element")
  await assertAsyncReject({}, "canvas element")
  await assertAsyncReject(
    { tagName: "DIV", transferControlToOffscreen: () => {} },
    "canvas element",
  )
  await assertAsyncReject({ tagName: "CANVAS" }, "canvas element")
  await assertAsyncReject(canvas1, "Canvas already owned")

  // Closed or detached foreign window rejects before transferControlToOffscreen().
  let closedTransferCalls = 0
  const closedForeign = createMockDocumentRealm({ closed: true })
  const closedCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(2).canvas), {
    ownerDocument: closedForeign.doc,
    transferControlToOffscreen() {
      closedTransferCalls++
      return createVisibleOffscreen(2).canvas
    },
  })
  await assertAsyncReject(closedCanvas, "closed")
  expect(closedTransferCalls).toBe(0)

  const nullViewForeign = createMockDocumentRealm()
  nullViewForeign.setDefaultViewNull()
  const nullViewCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(3).canvas), {
    ownerDocument: nullViewForeign.doc,
    transferControlToOffscreen() {
      closedTransferCalls++
      return createVisibleOffscreen(3).canvas
    },
  })
  await assertAsyncReject(nullViewCanvas, "closed")
  expect(closedTransferCalls).toBe(0)

  const detachedDocCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(4).canvas), {
    ownerDocument: null,
    transferControlToOffscreen() {
      closedTransferCalls++
      return createVisibleOffscreen(4).canvas
    },
  })
  await assertAsyncReject(detachedDocCanvas, "detached")
  expect(closedTransferCalls).toBe(0)

  const undefinedDocCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(5).canvas), {
    ownerDocument: undefined,
    transferControlToOffscreen() {
      closedTransferCalls++
      return createVisibleOffscreen(5).canvas
    },
  })
  await assertAsyncReject(undefinedDocCanvas, "detached")
  expect(closedTransferCalls).toBe(0)

  // Cross-realm structural canvas (fails instanceof HTMLCanvasElement) with lowercase tagName succeeds.
  const openForeign = createMockDocumentRealm({ dpr: 1.5 })
  const crossRealmCanvas = {
    tagName: "canvas",
    width: 12,
    height: 12,
    ownerDocument: openForeign.doc,
    transferControlToOffscreen: () => createVisibleOffscreen(6).canvas,
  } as unknown as HTMLCanvasElement
  await expect(surface1.rebindSink(crossRealmCanvas)).resolves.toEqual({
    republished: true,
    retainedLost: false,
  })

  // Reentrant disposal inside transferControlToOffscreen() rejects cleanly without posting.
  const reentrantCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(7).canvas), {
    transferControlToOffscreen() {
      surface1.dispose()
      return createVisibleOffscreen(7).canvas
    },
  })
  await assertAsyncReject(reentrantCanvas, "Surface unavailable")
  await assertAsyncReject(mockHtmlCanvas(createVisibleOffscreen(8).canvas), "Surface unavailable")
})

function createHoldableRebindWorker(
  createScratchCanvas: ReturnType<typeof createMockWebGl2Factory>["createCanvas"],
) {
  const queued: DisplayServiceRequest[] = []
  let inner: ReturnType<typeof createInProcessDisplayWorker> | undefined
  let hold = false
  const workerProxy = {
    onerror: null as (() => void) | null,
    onmessageerror: null as (() => void) | null,
    onmessage: null as ((event: MessageEvent<DisplayServiceReply>) => void) | null,
    postMessage(message: DisplayServiceRequest | ServiceBootstrap) {
      if (message.type === ServiceMessageType.bootstrap) {
        inner = createInProcessDisplayWorker({ createScratchCanvas })
        inner.worker.onmessage = (event) => workerProxy.onmessage?.(event)
        inner.worker.onerror = () => workerProxy.onerror?.()
        inner.worker.postMessage(message)
        return
      }
      if (hold && message.type === ServiceMessageType.surfaceRebind) {
        queued.push(message)
        return
      }
      inner!.worker.postMessage(message)
    },
    terminate() {
      inner?.worker.terminate()
    },
  }
  return {
    workerProxy,
    setHold(value: boolean) {
      hold = value
    },
    flushHeld() {
      for (const message of queued.splice(0)) inner!.worker.postMessage(message)
    },
  }
}

test("pipelined A -> B -> A2 rebinds handle both success and failed intermediate B, and createSurface rejects pendingSinks", async () => {
  mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const { workerProxy, setHold, flushHeld } = createHoldableRebindWorker(glMock.createCanvas)

  const owner = createDisplayOwner(() => {}, { worker: () => workerProxy as unknown as Worker })
  cleanups.push(() => owner.dispose())

  const vA = createVisibleOffscreen(1)
  const vB = createVisibleOffscreen(2)
  const vA2 = createVisibleOffscreen(3)
  const surface = owner.display.createSurface(mockHtmlCanvas(vA.canvas))
  await surface.presentShm(makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888))

  // Pipeline A -> B -> A2 where both succeed.
  setHold(true)
  const canvasB = mockHtmlCanvas(vB.canvas)
  const canvasA2 = mockHtmlCanvas(vA2.canvas)
  const p1 = surface.rebindSink(canvasB)
  // Duplicate rebind or createSurface onto in-flight pendingSink rejects!
  await expect(surface.rebindSink(canvasB)).rejects.toThrow("Canvas already owned")
  expect(() => owner.display.createSurface(canvasB)).toThrow("Canvas already owned")
  const p2 = surface.rebindSink(canvasA2)
  flushHeld()
  expect(await p1).toEqual({ republished: true, retainedLost: false })
  expect(await p2).toEqual({ republished: true, retainedLost: false })
  expect(vA2.transfers).toHaveLength(1)

  // Pipeline A2 -> badB (getContext returns null) -> A3: badB rejects, A3 recovers directly from A2!
  const badB = createVisibleOffscreen(4, { onGetContext: () => null })
  const vA3 = createVisibleOffscreen(5)
  const pBad = surface.rebindSink(mockHtmlCanvas(badB.canvas))
  const pRecover = surface.rebindSink(mockHtmlCanvas(vA3.canvas))
  flushHeld()
  await expect(pBad).rejects.toThrow("Bitmap renderer unavailable")
  expect(await pRecover).toEqual({ republished: true, retainedLost: false })
  expect(vA3.transfers).toHaveLength(1)

  // Abnormal worker failure (retireService) rejects pendingRebinds and clears pendingSinks so canvas is no longer owned.
  const canvasPendingOnFail = mockHtmlCanvas(createVisibleOffscreen(6).canvas)
  const pFail = surface.rebindSink(canvasPendingOnFail)
  workerProxy.onerror?.()
  await expect(pFail).rejects.toThrow("Display service retired")
  // Surface is lost and pendingSinks was cleared, so a new surface can take canvasPendingOnFail.
  const freshSurface = owner.display.createSurface(canvasPendingOnFail)
  freshSurface.dispose()
})

test("SurfaceObservers tracks per-document ResizeObserver, WeakMap unobserve across ownerDocument mutation, foreign pagehide, and owner.dispose()", async () => {
  const hostRealm = createMockDocumentRealm({
    dpr: 1,
    focused: true,
    visibilityState: "visible",
    withResizeObserver: true,
  })
  const foreignRealm = createMockDocumentRealm({
    dpr: 2,
    focused: true,
    visibilityState: "visible",
    withResizeObserver: true,
  })
  replaceGlobal(cleanups, "document", hostRealm.doc)
  replaceGlobal(cleanups, "ResizeObserver", hostRealm.view.ResizeObserver)
  replaceGlobal(cleanups, "requestAnimationFrame", () => 1)
  replaceGlobal(cleanups, "cancelAnimationFrame", () => {})

  // Unit-check SurfaceObservers directly for WeakMap mutation and dead foreign defaultView non-fallback.
  const changes: { count: number; forceClosed: boolean }[] = []
  const observers = new SurfaceObservers({
    onChange: (elements, forceClosed) => changes.push({ count: elements.size, forceClosed }),
  })
  const foreignCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(1).canvas), {
    width: 64,
    height: 48,
    ownerDocument: foreignRealm.doc,
  })
  observers.observe(foreignCanvas)
  expect(foreignRealm.observerInstances).toHaveLength(1)
  expect(foreignRealm.observerInstances[0]!.observed).toEqual([foreignCanvas])
  expect(hostRealm.observerInstances).toHaveLength(0)

  // Mutate ownerDocument externally before unobserve: WeakMap still cleans up foreignRealm!
  Object.assign(foreignCanvas, { ownerDocument: hostRealm.doc })
  observers.unobserve(foreignCanvas)
  expect(foreignRealm.observerInstances[0]!.disconnected).toBe(true)
  expect(foreignRealm.windowListeners.get("pagehide")).toBe(0)

  // Dead foreign defaultView never falls back to globalThis.ResizeObserver or globalThis DPR.
  const deadForeign = createMockDocumentRealm({ dpr: 3, focused: true })
  deadForeign.setDefaultViewNull()
  const deadCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(2).canvas), {
    width: 50,
    height: 40,
    ownerDocument: deadForeign.doc,
  })
  observers.observe(deadCanvas)
  expect(hostRealm.observerInstances).toHaveLength(0)
  expect(readElementMetrics(deadCanvas)).toEqual({ width: 50, height: 40, scale: 1000, flags: 0 })
  observers.dispose()

  // End-to-end with createDisplayOwner: foreign pagehide zeroes SurfaceInfo flags immediately and releases hooks.
  const owner = createDisplayOwner(() => {})
  cleanups.push(() => owner.dispose())
  const hostCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(3).canvas), {
    width: 80,
    height: 60,
    ownerDocument: hostRealm.doc,
  })
  const surface = owner.display.createSurface(hostCanvas)
  const grant = owner.display.grant({ surfaces: [surface], gpu: false })
  const info = grant.connection.surfaces[0]!.info
  expect(readInfoCells(info)).toEqual({
    width: 80,
    height: 60,
    scale: 1000,
    flags: SurfaceFlag.visible | SurfaceFlag.focused,
  })

  const popupCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(4).canvas), {
    width: 120,
    height: 90,
    ownerDocument: foreignRealm.doc,
  })
  await surface.rebindSink(popupCanvas)
  expect(readInfoCells(info)).toEqual({
    width: 120,
    height: 90,
    scale: 2000,
    flags: SurfaceFlag.visible | SurfaceFlag.focused,
  })
  // Host observer disconnected once last surface moved off host document.
  expect(hostRealm.observerInstances[0]!.disconnected).toBe(true)
  const popupObserver = foreignRealm.observerInstances.at(-1)!
  expect(popupObserver.disconnected).toBe(false)

  // Resize inside popup updates SurfaceInfo via popup's own ResizeObserver.
  popupCanvas.width = 200
  popupCanvas.height = 150
  popupObserver.trigger()
  expect(readInfoCells(info)).toEqual({
    width: 200,
    height: 150,
    scale: 2000,
    flags: SurfaceFlag.visible | SurfaceFlag.focused,
  })

  // Foreign pagehide tears down observers immediately and zeroes visible/focused flags even before view.closed flips.
  foreignRealm.fireWindow("pagehide")
  expect(popupObserver.disconnected).toBe(true)
  expect(foreignRealm.windowListeners.get("resize")).toBe(0)
  expect(foreignRealm.windowListeners.get("pagehide")).toBe(0)
  expect(readInfoCells(info)).toEqual({ width: 200, height: 150, scale: 1000, flags: 0 })

  // owner.dispose() disconnects remaining observers even without per-surface dispose().
  const secondSurface = owner.display.createSurface(
    Object.assign(mockHtmlCanvas(createVisibleOffscreen(5).canvas), {
      width: 30,
      height: 20,
      ownerDocument: foreignRealm.doc,
    }),
  )
  expect(secondSurface.id).toBeGreaterThan(0)
  const activePopupObserver = foreignRealm.observerInstances.at(-1)!
  expect(activePopupObserver.disconnected).toBe(false)
  grant.dispose()
  await owner.dispose()
  expect(activePopupObserver.disconnected).toBe(true)
  expect(foreignRealm.windowListeners.get("pagehide")).toBe(0)
})

test("surface.dispose() unobserves current owned.element, rejects in-flight rebind, and tracks pendingSinks", async () => {
  const hostRealm = createMockDocumentRealm({ withResizeObserver: true })
  replaceGlobal(cleanups, "document", hostRealm.doc)
  replaceGlobal(cleanups, "ResizeObserver", hostRealm.view.ResizeObserver)
  replaceGlobal(cleanups, "requestAnimationFrame", () => 1)
  replaceGlobal(cleanups, "cancelAnimationFrame", () => {})

  const glMock = createMockWebGl2Factory()
  const { workerProxy, setHold } = createHoldableRebindWorker(glMock.createCanvas)
  const owner = createDisplayOwner(() => {}, { worker: () => workerProxy as unknown as Worker })
  cleanups.push(() => owner.dispose())

  const c1 = Object.assign(mockHtmlCanvas(createVisibleOffscreen(1).canvas), {
    ownerDocument: hostRealm.doc,
  })
  const c2 = Object.assign(mockHtmlCanvas(createVisibleOffscreen(2).canvas), {
    ownerDocument: hostRealm.doc,
  })
  const c3 = Object.assign(mockHtmlCanvas(createVisibleOffscreen(3).canvas), {
    ownerDocument: hostRealm.doc,
  })
  const surface = owner.display.createSurface(c1)
  await surface.presentShm(makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888))
  await surface.rebindSink(c2)

  setHold(true)
  const inFlight = surface.rebindSink(c3)
  surface.dispose()
  await expect(inFlight).rejects.toThrow("Surface disposed")

  // Current owned.element (c2) was unobserved and host ResizeObserver disconnected cleanly.
  const obs = hostRealm.observerInstances[0]!
  expect(obs.unobserved).toContain(c1)
  expect(obs.unobserved).toContain(c2)
  expect(obs.disconnected).toBe(true)
})

test("unmap() FIFO ordering with rebindSink, software 2D reexport, 0x0 reexport guard, and post() DataCloneError", async () => {
  // 1. Software 2D ShmPresenter.reexport succeeds when WebGL2 is unavailable and rejects 0x0 bitmaps.
  let memoryUsed = 0
  let zeroExport = false
  const presenter = new ShmPresenter({
    memory: {
      get used() {
        return memoryUsed
      },
      limit: 1024 * 1024,
      reserve(bytes) {
        memoryUsed += bytes
      },
      release(bytes) {
        memoryUsed = Math.max(0, memoryUsed - bytes)
      },
    },
    createCanvas(width, height) {
      let w = width
      let h = height
      return {
        get width() {
          return w
        },
        set width(value: number) {
          w = value
        },
        get height() {
          return h
        },
        set height(value: number) {
          h = value
        },
        getContext(kind: string) {
          if (kind !== "2d") return null
          return {
            createImageData: (cw: number, ch: number) => ({
              width: cw,
              height: ch,
              data: new Uint8ClampedArray(cw * ch * 4),
            }),
            putImageData() {},
          }
        },
        transferToImageBitmap: () => (zeroExport ? createBitmapStub(0, 0) : createBitmapStub(w, h)),
      } as unknown as OffscreenCanvas
    },
  })
  cleanups.push(() => presenter.dispose())
  presenter.render(1, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888)).close()
  const exported = presenter.reexport(1, 8, 8)
  expect(exported).not.toBeNull()
  expect(exported!.width).toBe(8)
  exported!.close()
  zeroExport = true
  expect(presenter.reexport(1, 8, 8)).toBeNull()

  // 2. unmap() right before/after rebindSink leaves final sink clear, and DataCloneError keeps service alive.
  mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  let throwCloneError = false
  const base = createInProcessDisplayWorker({ createScratchCanvas: glMock.createCanvas })
  const origPost = base.worker.postMessage.bind(base.worker)
  base.worker.postMessage = ((message: DisplayServiceRequest | ServiceBootstrap) => {
    if (throwCloneError && message.type === ServiceMessageType.surfaceRebind) {
      throw new DOMException("cannot clone", "DataCloneError")
    }
    origPost(message)
  }) as Worker["postMessage"]
  const owner = createDisplayOwner(() => {}, { worker: () => base.worker })
  cleanups.push(() => owner.dispose())

  const v1 = createVisibleOffscreen(1)
  const v2 = createVisibleOffscreen(2)
  const v3 = createVisibleOffscreen(3)
  const surface = owner.display.createSurface(mockHtmlCanvas(v1.canvas))
  await surface.presentShm(makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888))

  throwCloneError = true
  const cloneCanvas = mockHtmlCanvas(v2.canvas)
  await expect(surface.rebindSink(cloneCanvas)).rejects.toThrow("cannot clone")
  throwCloneError = false

  // Service is still alive after DataCloneError and pendingSink was cleaned up.
  surface.unmap()
  expect(await surface.rebindSink(mockHtmlCanvas(v3.canvas))).toEqual({
    republished: false,
    retainedLost: false,
  })
  expect(v3.transfers).toHaveLength(0)
})

test("DisplaySurfaces.rebindSink rejects self-rebind without clearing installed bitmap", () => {
  const direct = new DisplaySurfaces()
  const v1 = createVisibleOffscreen(1)
  const v2 = createVisibleOffscreen(2)
  direct.register(1)
  direct.attach([{ id: 1, canvas: v1.canvas }])
  direct.presentBitmap(1, createBitmapStub(16, 12), 16, 12)
  expect(v1.transfers).toHaveLength(1)

  expect(direct.rebindSink(1, v1.canvas)).toEqual({
    ok: false,
    republished: false,
    retainedLost: false,
    message: "Surface already bound to canvas",
  })
  expect(v1.transferToImageBitmapCalls()).toBe(0)
  expect(v1.transfers).toHaveLength(1)
  expect(v1.transfers[0]).not.toBeNull()
  expect(direct.consumeVisibleClear()).toBe(false)

  // Subsequent rebind to a distinct sink still succeeds and republishes the retained frame.
  expect(direct.rebindSink(1, v2.canvas)).toEqual({
    ok: true,
    republished: true,
    retainedLost: false,
  })
  expect(v1.transfers.at(-1)).toBeNull()
  expect(v2.transfers).toHaveLength(1)
  direct.disposeAll()
})

test("owner.dispose() tears down foreign observers even when service retirement fails, and doc teardown survives view throw", async () => {
  const hostRealm = createMockDocumentRealm({ dpr: 1, withResizeObserver: true })
  const foreignRealm = createMockDocumentRealm({ dpr: 2, withResizeObserver: true })
  replaceGlobal(cleanups, "document", hostRealm.doc)
  replaceGlobal(cleanups, "requestAnimationFrame", () => 1)
  replaceGlobal(cleanups, "cancelAnimationFrame", () => {})

  // 1. Even if view.removeEventListener throws on a closing foreign window, doc visibilitychange listener is removed.
  const throwingRealm = createMockDocumentRealm({ dpr: 2, withResizeObserver: true })
  throwingRealm.view.removeEventListener = () => {
    throw new Error("closing foreign view")
  }
  const isolatedObservers = new SurfaceObservers({ onChange: () => {} })
  const throwingCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(1).canvas), {
    ownerDocument: throwingRealm.doc,
  })
  isolatedObservers.observe(throwingCanvas)
  expect(throwingRealm.docListeners.get("visibilitychange")).toBe(1)
  isolatedObservers.unobserve(throwingCanvas)
  expect(throwingRealm.docListeners.get("visibilitychange")).toBe(0)
  isolatedObservers.dispose()

  // 2. When worker.terminate() fails during owner.dispose(), foreign observers and listeners are still torn down.
  const glMock = createMockWebGl2Factory()
  const base = createInProcessDisplayWorker({ createScratchCanvas: glMock.createCanvas })
  const origTerminate = base.worker.terminate.bind(base.worker)
  base.worker.terminate = () => {
    origTerminate()
    throw new Error("worker terminate failed")
  }
  const owner = createDisplayOwner(() => {}, { worker: () => base.worker })
  const foreignCanvas = Object.assign(mockHtmlCanvas(createVisibleOffscreen(2).canvas), {
    ownerDocument: foreignRealm.doc,
  })
  const surface = owner.display.createSurface(foreignCanvas)
  await surface.presentShm(makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888))

  const foreignObserver = foreignRealm.observerInstances.at(-1)!
  expect(foreignObserver.disconnected).toBe(false)
  expect(foreignRealm.windowListeners.get("pagehide")).toBe(1)
  expect(foreignRealm.docListeners.get("visibilitychange")).toBe(1)

  await expect(owner.dispose()).rejects.toThrow("worker terminate failed")
  expect(foreignObserver.disconnected).toBe(true)
  expect(foreignRealm.windowListeners.get("pagehide")).toBe(0)
  expect(foreignRealm.docListeners.get("visibilitychange")).toBe(0)
})
