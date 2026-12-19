import { afterEach, expect, test } from "bun:test"
import { createDisplayOwner, type DisplaySurface } from "../browser/display/owner.js"
import {
  DISPLAY_IMAGE_SURFACE_LIMIT,
  DISPLAY_SURFACE_LIMIT,
  DisplayPixelFormat,
  GPU_SURFACE_LIMIT,
  type GraphicsOpen,
} from "../browser/display/protocol.js"
import { DisplayService, type DisplayGpuModule } from "../browser/display/service.js"
import { DisplaySurfaces } from "../browser/display/surfaces.js"
import { PresentMode } from "../browser/gpu/protocol.js"
import { GpuSurfaces } from "../browser/gpu/surfaces.js"
import * as gpuServiceModule from "../browser/gpu/service.js"
import { graphicsOpen, rig as coreRig } from "./fixtures/gpu/core-fixture.js"
import { serviceAccess } from "./fixtures/gpu/service-access.js"
import {
  createInProcessDisplayWorker,
  createMockWebGl2Factory,
  createVisibleOffscreen,
  makeShmFrame,
  mockDomEnvironment,
  mockHtmlCanvas,
  replaceGlobal,
} from "./fixtures/display/mock-display.js"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

test("DisplayService never loads GPU replay on SHM-only presentation, unmap, tick, or disposal", async () => {
  const glMock = createMockWebGl2Factory()
  let gpuLoads = 0
  const service = new DisplayService(() => {}, {
    access: serviceAccess(),
    createScratchCanvas: glMock.createCanvas,
    loadGpu: async () => {
      gpuLoads++
      return gpuServiceModule
    },
  })
  cleanups.push(() => service.dispose())

  const visible = createVisibleOffscreen(1)
  service.receive({ type: "surface-register", id: 1, imageId: 10 })
  service.receive({ type: "surface-attach", surfaces: [{ id: 1, canvas: visible.canvas }] })
  service.receive({
    type: "shm-present",
    id: 1,
    frame: makeShmFrame(4, 3, DisplayPixelFormat.Xrgb8888),
  })
  service.receive({ type: "tick" })
  service.receive({ type: "surface-unmap", id: 1 })
  service.receive({ type: "surface-dispose", id: 1 })

  expect(gpuLoads).toBe(0)
  expect(service.gpuLoaded).toBe(false)
  expect(service.snapshot()).toMatchObject({
    gpuLoaded: false,
    connections: 0,
    shmDraws: 1,
    shmTexturesLive: 0,
    registeredSurfaces: 0,
  })
  expect(visible.transfers).toHaveLength(3)
  expect(visible.transfers[0]).not.toBeNull()
  expect(visible.transfers[1]).toBeNull()
  expect(visible.transfers[2]).toBeNull()
})

test("DisplayService lazily loads GPU module only on GPU open and settles opens if load fails", async () => {
  let loadCalls = 0
  let resolveModule!: (mod: DisplayGpuModule) => void
  const service = new DisplayService(() => {}, {
    access: serviceAccess(),
    root: {},
    loadGpu: () => {
      loadCalls++
      return new Promise<DisplayGpuModule>((resolve) => {
        resolveModule = resolve
      })
    },
  })
  cleanups.push(() => service.dispose())

  const open: GraphicsOpen = graphicsOpen()
  service.receive({ type: "open", grant: 1, open, surfaces: [] })
  expect(loadCalls).toBe(1)
  expect(service.gpuLoaded).toBe(false)
  resolveModule(gpuServiceModule)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(service.gpuLoaded).toBe(true)
  expect(Atomics.load(new Int32Array(open.control), 0)).toBe(1)
  expect(service.snapshot()).toMatchObject({ gpuLoaded: true, connections: 1 })

  const failingService = new DisplayService(() => {}, {
    access: serviceAccess(),
    loadGpu: async () => {
      throw new Error("chunk unavailable")
    },
  })
  cleanups.push(() => failingService.dispose())
  const failedOpen = graphicsOpen(2)
  failingService.receive({ type: "open", grant: 1, open: failedOpen, surfaces: [] })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(Atomics.load(new Int32Array(failedOpen.control), 0)).toBe(-64)
  expect(failingService.gpuLoaded).toBe(false)
})

test("software surfaces exceed 16 up to 32 per image and 64 per runtime while GPU bindings cap at 16", () => {
  mockDomEnvironment(cleanups)
  const owner = createDisplayOwner(() => {})
  cleanups.push(() => owner.dispose())

  const image1: DisplaySurface[] = []
  for (let i = 0; i < DISPLAY_IMAGE_SURFACE_LIMIT; i++) {
    image1.push(
      owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(i + 1).canvas), {
        imageId: 1,
      }),
    )
  }
  expect(image1).toHaveLength(32)
  expect(() =>
    owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(999).canvas), { imageId: 1 }),
  ).toThrow("Image display surface limit")

  const image2: DisplaySurface[] = []
  for (let i = 0; i < DISPLAY_IMAGE_SURFACE_LIMIT; i++) {
    image2.push(
      owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(100 + i).canvas), {
        imageId: 2,
      }),
    )
  }
  expect(image1.length + image2.length).toBe(DISPLAY_SURFACE_LIMIT)
  expect(() =>
    owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(1000).canvas), {
      imageId: 3,
    }),
  ).toThrow("Display surface limit")

  // Both GPU and software grants allow up to 32 listed surfaces (image ceiling); GPU bindings cap at 16 at configure time.
  const gpuGrant = owner.display.grant({ gpu: true, surfaces: image1 })
  expect(gpuGrant.connection.surfaces).toHaveLength(32)
  gpuGrant.dispose()
  gpuGrant.connection.port.close()
  expect(() =>
    owner.display.grant({ gpu: true, surfaces: image1.concat(image2.slice(0, 1)) }),
  ).toThrow("Image display surface limit")
  const swGrant = owner.display.grant({ gpu: false, surfaces: image1 })
  expect(swGrant.connection.surfaces).toHaveLength(32)
  swGrant.dispose()
  swGrant.connection.port.close()

  // Disposing a surface frees both its per-image and runtime slots.
  image1.pop()!.dispose()
  const replacement = owner.display.createSurface(
    mockHtmlCanvas(createVisibleOffscreen(2000).canvas),
    { imageId: 1 },
  )
  expect(replacement.id).toBeGreaterThan(64)

  // Worker-side: 24 visible surfaces in DisplaySurfaces, max 16 active GPU bindings in GpuSurfaces.
  class NativeTexture {
    destroy() {}
  }
  class NativeDevice {
    readonly lost = new Promise<never>(() => {})
    createTexture() {
      return new NativeTexture()
    }
  }
  class NativeContext {
    configure() {}
    unconfigure() {}
  }
  class NativeCanvas {
    getContext() {
      return new NativeContext()
    }
  }
  replaceGlobal(cleanups, "GPUDevice", NativeDevice)
  replaceGlobal(cleanups, "GPUCanvasContext", NativeContext)
  replaceGlobal(cleanups, "OffscreenCanvas", NativeCanvas)

  const displaySurfaces = new DisplaySurfaces()
  const gpuSurfaces = new GpuSurfaces(displaySurfaces.presentationTarget())
  const ids = Array.from({ length: 24 }, (_, idx) => idx + 1)
  for (const id of ids) {
    displaySurfaces.register(id, 1)
    displaySurfaces.attach([{ id, canvas: createVisibleOffscreen(id).canvas }])
  }
  const { connection } = coreRig({ root: {} })
  const surfaceConn = gpuSurfaces.connection(ids, connection.completions)
  const device = new NativeDevice()
  const refs: object[] = []
  for (let i = 0; i < GPU_SURFACE_LIMIT; i++) {
    const ref = surfaceConn.create(i + 1, "", { id: i + 1, generation: 1 })
    surfaceConn.configure(ref, {
      device,
      width: 4,
      height: 4,
      format: "bgra8unorm",
      usage: 2,
      alphaMode: "opaque",
      viewFormats: [],
      presentMode: PresentMode.fifo,
    })
    refs.push(ref)
  }
  expect(gpuSurfaces.bindingCount).toBe(16)
  // configure() never resizes visible canvases prematurely.
  expect(displaySurfaces.get(1)!.canvas.width).toBe(1)

  const ref17 = surfaceConn.create(17, "", { id: 17, generation: 1 })
  expect(() =>
    surfaceConn.configure(ref17, {
      device,
      width: 4,
      height: 4,
      format: "bgra8unorm",
      usage: 2,
      alphaMode: "opaque",
      viewFormats: [],
      presentMode: PresentMode.fifo,
    }),
  ).toThrow("GPU surface binding limit")

  // Unconfiguring frees a binding slot for the 17th surface.
  surfaceConn.unconfigure(refs[0]!)
  expect(gpuSurfaces.bindingCount).toBe(15)
  surfaceConn.configure(ref17, {
    device,
    width: 4,
    height: 4,
    format: "bgra8unorm",
    usage: 2,
    alphaMode: "opaque",
    viewFormats: [],
    presentMode: PresentMode.fifo,
  })
  expect(gpuSurfaces.bindingCount).toBe(16)
  surfaceConn.dispose()
  displaySurfaces.disposeAll()
})

test("ShmPresenter uses one WebGL2 context, disables blend/premultiply, handles damage/DPR/eviction/disposal", () => {
  const glMock = createMockWebGl2Factory()
  // Tight budget to exercise LRU texture eviction under pixel-memory pressure.
  // Surface 1 (8x8 = 256B texture + 256B visible) + scratch (256B) = 768B.
  // Surface 2 (8x8 = 256B texture + 256B visible) -> total 1280B; cap at 1100B forces eviction of surface 1's texture!
  const surfaces = new DisplaySurfaces({
    createScratchCanvas: glMock.createCanvas,
    pixelMemoryLimit: 1100,
  })
  const v1 = createVisibleOffscreen(1)
  const v2 = createVisibleOffscreen(2)
  surfaces.register(1)
  surfaces.register(2)
  surfaces.attach([
    { id: 1, canvas: v1.canvas },
    { id: 2, canvas: v2.canvas },
  ])

  // 1. First XRGB8888 upload -> texImage2D with UNPACK_PREMULTIPLY_ALPHA_WEBGL=0 and BLEND disabled.
  surfaces.presentShm(1, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [10, 20, 30, 0]))
  expect(glMock.canvasesCreated()).toBe(1)
  expect(glMock.uniformValues.get("u_forceOpaque")).toBe(1)
  expect(glMock.calls.some((c) => c.op === "texImage2D")).toBe(true)
  expect(
    glMock.calls.some((c) => c.op === "pixelStorei" && c.args[0] === 0x9241 && c.args[1] === 0),
  ).toBe(true)
  expect(glMock.calls.some((c) => c.op === "disable" && c.args[0] === 0x0be2)).toBe(true)
  expect(v1.dimensions()).toEqual({ width: 8, height: 8 })

  // 2. Full ARGB8888 frame establishes a compatible base, then partial damage uses texSubImage2D clipped to bounds.
  surfaces.presentShm(1, makeShmFrame(8, 8, DisplayPixelFormat.Argb8888, [10, 20, 30, 255]))
  glMock.calls.length = 0
  surfaces.presentShm(
    1,
    makeShmFrame(8, 8, DisplayPixelFormat.Argb8888, [100, 50, 25, 128], {
      damage: [
        { x: -2, y: -2, width: 4, height: 4 }, // clips to (0, 0, 2, 2)
        { x: 20, y: 20, width: 4, height: 4 }, // completely outside -> skipped
      ],
    }),
  )
  expect(glMock.uniformValues.get("u_forceOpaque")).toBe(0)
  expect(glMock.calls.some((c) => c.op === "texImage2D")).toBe(false)
  const subCalls = glMock.calls.filter((c) => c.op === "texSubImage2D")
  expect(subCalls).toHaveLength(1)
  expect(subCalls[0]!.args.slice(2, 6)).toEqual([0, 0, 2, 2])
  // UNPACK_ROW_LENGTH restored to 0 after upload.
  const rowLengths = glMock.calls.filter((c) => c.op === "pixelStorei" && c.args[0] === 0x0cf2)
  expect(rowLengths.at(-1)?.args[1]).toBe(0)

  // 3. Packed damage rect upload (VFS readRects style).
  glMock.calls.length = 0
  const packed = new Uint8Array(2 * 2 * 4)
  packed.fill(0x7f)
  surfaces.presentShm(1, {
    width: 8,
    height: 8,
    format: DisplayPixelFormat.Argb8888,
    pixels: packed.buffer,
    packedRects: [{ x: 3, y: 4, width: 2, height: 2, byteOffset: 0, stride: 8 }],
  })
  const packedSub = glMock.calls.filter((c) => c.op === "texSubImage2D")
  expect(packedSub).toHaveLength(1)
  expect(packedSub[0]!.args.slice(2, 6)).toEqual([3, 4, 2, 2])

  // 4. Pixel-memory pressure on second surface evicts LRU texture from surface 1.
  surfaces.presentShm(2, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888))
  expect(glMock.canvasesCreated()).toBe(1) // Still one shared WebGL2 context!
  expect(surfaces.snapshot().shmEvictions).toBeGreaterThanOrEqual(1)
  expect(glMock.deletedTextures.length).toBeGreaterThanOrEqual(1)

  // 5. DPR / size change reallocates texture and updates visible backing.
  glMock.calls.length = 0
  surfaces.presentShm(2, makeShmFrame(4, 6, DisplayPixelFormat.Xrgb8888))
  expect(glMock.calls.some((c) => c.op === "texImage2D")).toBe(true)
  expect(v2.dimensions()).toEqual({ width: 4, height: 6 })

  // 6. Disposal clears retained pixels and reclaims GL textures + pixel memory.
  surfaces.dispose(1)
  surfaces.dispose(2)
  expect(v1.transfers.at(-1)).toBeNull()
  expect(v2.transfers.at(-1)).toBeNull()
  const snap = surfaces.snapshot()
  expect(snap.surfaces).toBe(0)
  expect(snap.shmTexturesLive).toBe(0)
  expect(snap.visiblePixelBytes).toBe(0)
  expect(snap.shmTextureBytes).toBe(0)
  expect(snap.shmScratchBytes).toBe(4) // Shrunk to 1x1 minimum.
  surfaces.disposeAll()
  expect(surfaces.snapshot().pixelMemoryBytes).toBe(0)
})

test("rAF revision latch waits for requestAnimationFrame before resizing/installing and acks after install", async () => {
  const { flushRaf } = mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const events: string[] = []
  const bridge = createInProcessDisplayWorker({ createScratchCanvas: glMock.createCanvas }, events)

  const owner = createDisplayOwner(() => {}, {
    worker: () => bridge.worker,
  })
  cleanups.push(() => owner.dispose())

  const v1 = createVisibleOffscreen(1, { events })
  const v2 = createVisibleOffscreen(2, { events })
  const s1 = owner.display.createSurface(mockHtmlCanvas(v1.canvas))
  const s2 = owner.display.createSurface(mockHtmlCanvas(v2.canvas))

  let committed = false
  const commitPromise = owner.display
    .stageRevision(1, 1, [
      { surface: s1, frame: makeShmFrame(10, 6, DisplayPixelFormat.Xrgb8888) },
      { surface: s2, frame: makeShmFrame(8, 4, DisplayPixelFormat.Argb8888) },
    ])
    .then((result) => {
      committed = true
      events.push("commit-resolved")
      return result
    })

  await Promise.resolve()
  // Worker staged bitmaps and signaled ready, but visible canvases MUST NOT resize or install before rAF!
  expect(events).toContain("reply:revision-ready")
  expect(v1.dimensions()).toEqual({ width: 1, height: 1 })
  expect(v2.dimensions()).toEqual({ width: 1, height: 1 })
  expect(v1.transfers).toHaveLength(0)
  expect(v2.transfers).toHaveLength(0)
  expect(committed).toBe(false)
  expect(bridge.service()!.snapshot()).toMatchObject({ gpuLoaded: false, stagedRevisions: 1 })

  // Trigger page rAF: page sends latch -> worker resizes + installs bitmaps -> worker acks -> commit resolves.
  events.push("raf")
  flushRaf()
  const commit = await commitPromise
  expect(commit).toEqual({ group: 1, revision: 1, latchedRevision: 1, applied: true })
  expect(v1.dimensions()).toEqual({ width: 10, height: 6 })
  expect(v2.dimensions()).toEqual({ width: 8, height: 4 })
  expect(v1.transfers).toHaveLength(1)
  expect(v2.transfers).toHaveLength(1)
  expect(bridge.service()!.snapshot().stagedRevisions).toBe(0)
  expect(bridge.service()!.snapshot().stagedPixelBytes).toBe(0)

  const rafIndex = events.indexOf("raf")
  const latchReqIndex = events.indexOf("req:latch")
  const resize1Index = events.indexOf("resize-w:1:10")
  const install1Index = events.indexOf("install:1")
  const install2Index = events.indexOf("install:2")
  const latchedReplyIndex = events.indexOf("reply:revision-latched")
  const resolvedIndex = events.indexOf("commit-resolved")
  expect(rafIndex).toBeLessThan(latchReqIndex)
  expect(latchReqIndex).toBeLessThan(resize1Index)
  expect(resize1Index).toBeLessThan(install1Index)
  expect(install1Index).toBeLessThan(install2Index)
  expect(install2Index).toBeLessThan(latchedReplyIndex)
  expect(latchedReplyIndex).toBeLessThan(resolvedIndex)

  // Superseding revision before rAF: stage rev 2 and rev 3 -> single rAF latches rev 3 and closes rev 2's bitmap.
  const rev2 = owner.display.stageRevision(1, 2, [
    { surface: s1, frame: makeShmFrame(12, 6, DisplayPixelFormat.Xrgb8888) },
  ])
  const rev3 = owner.display.stageRevision(1, 3, [
    { surface: s1, frame: makeShmFrame(14, 8, DisplayPixelFormat.Xrgb8888) },
  ])
  flushRaf()
  const [r2, r3] = await Promise.all([rev2, rev3])
  expect(r2).toEqual({ group: 1, revision: 2, latchedRevision: 3, applied: false })
  expect(r3).toEqual({ group: 1, revision: 3, latchedRevision: 3, applied: true })
  expect(v1.dimensions()).toEqual({ width: 14, height: 8 })
  // Superseded bitmap (id 3) was closed without installation.
  expect(glMock.bitmaps[2]?.closed).toBe(true)
  expect(bridge.service()!.snapshot().stagedRevisions).toBe(0)
  expect(bridge.service()!.snapshot().stagedPixelBytes).toBe(0)
})
