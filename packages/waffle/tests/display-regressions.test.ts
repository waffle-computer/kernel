import { afterEach, expect, test } from "bun:test"
import { createDisplayOwner, type DisplaySurface } from "../browser/display/owner.js"
import {
  DISPLAY_IMAGE_SURFACE_LIMIT,
  DISPLAY_MAX_SURFACE_DIM,
  DisplayPixelFormat,
  DisplayShmError,
  DisplayShmErrorCode,
  GPU_ERRNO,
  GPU_TERMINAL,
  OpenControl,
  OpenStatus,
  RING_WAKE_CELL,
} from "../browser/display/protocol.js"
import {
  ServiceMessageType,
  type DisplayServiceReply,
} from "../browser/display/service-protocol.js"
import { DisplayService, type DisplayGpuModule } from "../browser/display/service.js"
import { createGpuService } from "../browser/gpu/service.js"
import { DisplaySurfaces } from "../browser/display/surfaces.js"
import { deferred, graphicsOpen } from "./fixtures/gpu/core-fixture.js"
import { serviceAccess } from "./fixtures/gpu/service-access.js"
import {
  createInProcessDisplayWorker,
  createMockWebGl2Factory,
  createVisibleOffscreen,
  makeShmFrame,
  mockDomEnvironment,
  mockHtmlCanvas,
} from "./fixtures/display/mock-display.js"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const nextTask = () => new Promise<void>((resolve) => setImmediate(resolve))

async function waitForReply(
  replies: readonly DisplayServiceReply[],
  predicate: (reply: DisplayServiceReply) => boolean,
): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if (replies.some(predicate)) return
    await nextTask()
  }
  throw new Error("Timed out waiting for DisplayService reply")
}

test("P1-1: failed lazy GPU import never writes to retired GPU controls after retirement ack", async () => {
  const gpuLoad = deferred<DisplayGpuModule>()
  const replies: DisplayServiceReply[] = []
  const service = new DisplayService((reply) => replies.push(reply), {
    access: serviceAccess(),
    loadGpu: () => gpuLoad.promise,
  })
  cleanups.push(() => service.dispose())

  const retiredOpen = graphicsOpen(1)
  const liveOpen = graphicsOpen(2)
  service.receive({ type: "open", grant: 1, open: retiredOpen, surfaces: [] })
  service.receive({ type: "open", grant: 2, open: liveOpen, surfaces: [] })
  service.receive({ type: "revoke", grant: 1 })
  await waitForReply(replies, (reply) => reply.type === "retired" && reply.grant === 1)

  const cmdWakeBefore = Atomics.load(new Int32Array(retiredOpen.commands), RING_WAKE_CELL)
  const repWakeBefore = Atomics.load(new Int32Array(retiredOpen.replies), RING_WAKE_CELL)
  const frozen = [
    retiredOpen.control,
    retiredOpen.commands,
    retiredOpen.replies,
    retiredOpen.arena,
  ].map((buffer) => Array.from(new Uint8Array(buffer)))

  gpuLoad.reject(new Error("lazy gpu chunk failed"))
  await nextTask()
  await nextTask()

  expect(Atomics.load(new Int32Array(retiredOpen.commands), RING_WAKE_CELL)).toBe(cmdWakeBefore)
  expect(Atomics.load(new Int32Array(retiredOpen.replies), RING_WAKE_CELL)).toBe(repWakeBefore)
  expect(
    [retiredOpen.control, retiredOpen.commands, retiredOpen.replies, retiredOpen.arena].map(
      (buffer) => Array.from(new Uint8Array(buffer)),
    ),
  ).toEqual(frozen)
  // Concurrent live grant still settles cleanly with service error.
  expect(Atomics.load(new Int32Array(liveOpen.control), OpenControl.status)).toBe(
    GPU_ERRNO.terminal,
  )
  expect(Atomics.load(new Int32Array(liveOpen.control), OpenControl.reason)).toBe(
    GPU_TERMINAL.service,
  )
})

test("P1-2: unmap or disposal cancels the entire staged revision immediately without waiting for rAF", async () => {
  const { flushRaf } = mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const bridge = createInProcessDisplayWorker({ createScratchCanvas: glMock.createCanvas })
  const owner = createDisplayOwner(() => {}, { worker: () => bridge.worker })
  cleanups.push(() => owner.dispose())

  const v1 = createVisibleOffscreen(1)
  const v2 = createVisibleOffscreen(2)
  const s1 = owner.display.createSurface(mockHtmlCanvas(v1.canvas))
  const s2 = owner.display.createSurface(mockHtmlCanvas(v2.canvas))

  // Unmapping s1 cancels the whole [s1, s2] revision immediately, closes both bitmaps, and never latches s2.
  const rev1 = owner.display.stageRevision(1, 1, [
    { surface: s1, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
    { surface: s2, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
  ])
  s1.unmap()
  await expect(rev1).rejects.toThrow("Surface unmapped")
  expect(glMock.bitmaps[0]?.closed).toBe(true)
  expect(glMock.bitmaps[1]?.closed).toBe(true)
  expect(bridge.service()!.snapshot()).toMatchObject({ stagedRevisions: 0, stagedPixelBytes: 0 })
  flushRaf()
  expect(v2.transfers).toHaveLength(0)

  // Disposing s1 also cancels the entire staged revision immediately without waiting for rAF.
  const rev2 = owner.display.stageRevision(1, 2, [
    { surface: s1, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
    { surface: s2, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
  ])
  s1.dispose()
  await expect(rev2).rejects.toThrow("Surface disposed")
  expect(glMock.bitmaps[2]?.closed).toBe(true)
  expect(glMock.bitmaps[3]?.closed).toBe(true)
  expect(bridge.service()!.snapshot()).toMatchObject({ stagedRevisions: 0, stagedPixelBytes: 0 })
  flushRaf()
  expect(v2.transfers).toHaveLength(0)
})

test("P1-2: install exception during latch rejects the revision and closes remaining bitmaps", async () => {
  const { flushRaf } = mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const bridge = createInProcessDisplayWorker({ createScratchCanvas: glMock.createCanvas })
  const owner = createDisplayOwner(() => {}, { worker: () => bridge.worker })
  cleanups.push(() => owner.dispose())

  let failTransfer = true
  const v1 = createVisibleOffscreen(1, {
    onTransfer(bitmap) {
      if (bitmap !== null && failTransfer) throw new Error("transfer boom")
    },
  })
  const v2 = createVisibleOffscreen(2)
  const s1 = owner.display.createSurface(mockHtmlCanvas(v1.canvas))
  const s2 = owner.display.createSurface(mockHtmlCanvas(v2.canvas))

  const rev1 = owner.display.stageRevision(1, 1, [
    { surface: s1, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
    { surface: s2, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
  ])
  flushRaf()
  await expect(rev1).rejects.toThrow("transfer boom")
  expect(glMock.bitmaps[0]?.closed).toBe(true)
  expect(glMock.bitmaps[1]?.closed).toBe(true)
  expect(v2.transfers).toHaveLength(0)
  expect(bridge.service()!.snapshot()).toMatchObject({ stagedRevisions: 0, stagedPixelBytes: 0 })

  failTransfer = false
  const rev2 = owner.display.stageRevision(1, 2, [
    { surface: s1, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
  ])
  flushRaf()
  await expect(rev2).resolves.toMatchObject({ revision: 2, applied: true })
})

test("P1-3: disposing and immediately replacing a surface at the 32-surface quota succeeds cleanly", async () => {
  const { flushRaf } = mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const bridge = createInProcessDisplayWorker({ createScratchCanvas: glMock.createCanvas })
  const owner = createDisplayOwner(() => {}, { worker: () => bridge.worker })
  cleanups.push(() => owner.dispose())

  const surfaces: DisplaySurface[] = []
  for (let i = 0; i < DISPLAY_IMAGE_SURFACE_LIMIT; i++) {
    surfaces.push(
      owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(i + 1).canvas), {
        imageId: 7,
      }),
    )
  }
  const initial = owner.display.stageRevision(
    1,
    1,
    surfaces.map((surface) => ({
      surface,
      frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888),
    })),
  )
  flushRaf()
  await expect(initial).resolves.toMatchObject({ revision: 1, applied: true })

  // Dispose one at quota and immediately create + stage its replacement.
  surfaces.pop()!.dispose()
  const replacement = owner.display.createSurface(
    mockHtmlCanvas(createVisibleOffscreen(99).canvas),
    {
      imageId: 7,
    },
  )
  const replaced = owner.display.stageRevision(1, 2, [
    { surface: replacement, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
  ])
  flushRaf()
  await expect(replaced).resolves.toMatchObject({ revision: 2, applied: true })
  expect(bridge.onerrorCalls()).toBe(0)
  expect(bridge.service()!.snapshot().registeredSurfaces).toBe(DISPLAY_IMAGE_SURFACE_LIMIT)
})

test("P1-3: failed surface cleanup retains the quota charge without retiring sibling surfaces", async () => {
  const { flushRaf } = mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const bridge = createInProcessDisplayWorker({ createScratchCanvas: glMock.createCanvas })
  const owner = createDisplayOwner(() => {}, { worker: () => bridge.worker })
  cleanups.push(() => owner.dispose().catch(() => {}))

  const surfaces: DisplaySurface[] = []
  for (let i = 0; i < DISPLAY_IMAGE_SURFACE_LIMIT; i++) {
    const isFailing = i === DISPLAY_IMAGE_SURFACE_LIMIT - 1
    const vis = createVisibleOffscreen(i + 1, {
      onTransfer(bitmap) {
        if (isFailing && bitmap === null) throw new Error("clear failed")
      },
    })
    surfaces.push(owner.display.createSurface(mockHtmlCanvas(vis.canvas), { imageId: 9 }))
  }
  const initial = owner.display.stageRevision(
    1,
    1,
    surfaces.map((surface) => ({
      surface,
      frame: makeShmFrame(2, 2, DisplayPixelFormat.Xrgb8888),
    })),
  )
  flushRaf()
  await expect(initial).resolves.toMatchObject({ applied: true })

  surfaces.pop()!.dispose()
  expect(bridge.service()!.snapshot()).toMatchObject({
    registeredSurfaces: DISPLAY_IMAGE_SURFACE_LIMIT,
    cleanupFailures: 1,
  })
  // Page also observed surfaceRetained and refuses creating a replacement over the retained charge.
  expect(() =>
    owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(200).canvas), { imageId: 9 }),
  ).toThrow("Image display surface limit")
  // Sibling surface 1 remains unaffected and healthy.
  const sibling = owner.display.stageRevision(1, 2, [
    { surface: surfaces[0]!, frame: makeShmFrame(2, 2, DisplayPixelFormat.Xrgb8888) },
  ])
  flushRaf()
  await expect(sibling).resolves.toMatchObject({ applied: true })
  expect(bridge.onerrorCalls()).toBe(0)
})

test("P1-4: rejected direct presentShm frames report errors to caller and keep sibling surfaces alive", async () => {
  const { flushRaf } = mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const bridge = createInProcessDisplayWorker({
    createScratchCanvas: glMock.createCanvas,
    pixelMemoryLimit: 1024,
  })
  const owner = createDisplayOwner(() => {}, { worker: () => bridge.worker })
  cleanups.push(() => owner.dispose())

  const s1 = owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(1).canvas))
  const s2 = owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(2).canvas))
  await s1.presentShm(makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888))
  await s2.presentShm(makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888))

  // 4097px wide frame fails with invalidFrame without taking down the worker.
  const oversized = s1.presentShm({
    width: DISPLAY_MAX_SURFACE_DIM + 1,
    height: 1,
    format: DisplayPixelFormat.Xrgb8888,
    pixels: new ArrayBuffer((DISPLAY_MAX_SURFACE_DIM + 1) * 4),
  })
  await expect(oversized).rejects.toMatchObject({
    name: "DisplayShmError",
    code: DisplayShmErrorCode.invalidFrame,
  })

  // Pixel-budget exhaustion fails with pixelMemoryLimit without taking down the worker.
  const overBudget = s1.presentShm(makeShmFrame(32, 32, DisplayPixelFormat.Xrgb8888))
  await expect(overBudget).rejects.toMatchObject({
    name: "DisplayShmError",
    code: DisplayShmErrorCode.pixelMemoryLimit,
  })
  expect(bridge.onerrorCalls()).toBe(0)

  // Sibling surface continues presenting both directly and via staged revisions.
  await expect(
    s2.presentShm(makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888)),
  ).resolves.toBeUndefined()
  const siblingRev = owner.display.stageRevision(1, 1, [
    { surface: s2, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
  ])
  flushRaf()
  await expect(siblingRev).resolves.toMatchObject({ applied: true })
})

test("P1-5: partial uploads reject missing, evicted, context-lost, resized, format-changed, or batch-invalidated bases", () => {
  const glMock = createMockWebGl2Factory()
  const surfaces = new DisplaySurfaces({
    createScratchCanvas: glMock.createCanvas,
    pixelMemoryLimit: 1100,
  })
  surfaces.register(1)
  surfaces.register(2)
  surfaces.attach([
    { id: 1, canvas: createVisibleOffscreen(1).canvas },
    { id: 2, canvas: createVisibleOffscreen(2).canvas },
  ])

  const expectFullRefreshRequired = (action: () => void) => {
    try {
      action()
      throw new Error("Expected DisplayShmError(full-refresh-required)")
    } catch (error) {
      expect(error).toBeInstanceOf(DisplayShmError)
      expect((error as DisplayShmError).code).toBe(DisplayShmErrorCode.fullRefreshRequired)
    }
  }

  const packed1x1 = (): {
    width: number
    height: number
    format: DisplayPixelFormat
    pixels: ArrayBuffer
    packedRects: [
      { x: number; y: number; width: number; height: number; byteOffset: number; stride: number },
    ]
  } => ({
    width: 8,
    height: 8,
    format: DisplayPixelFormat.Xrgb8888,
    pixels: new Uint8Array([1, 2, 3, 255]).buffer,
    packedRects: [{ x: 0, y: 0, width: 1, height: 1, byteOffset: 0, stride: 4 }],
  })

  // 1. Initial partial upload rejected with zero texImage2D(null) black allocation.
  expectFullRefreshRequired(() => surfaces.presentShm(1, packed1x1()))
  expect(glMock.calls.some((call) => call.op === "texImage2D")).toBe(false)

  // 2. Full upload succeeds, then LRU eviction invalidates s1's base so packed 1x1 is rejected.
  surfaces.presentShm(1, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [128, 128, 128, 255]))
  surfaces.presentShm(2, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [64, 64, 64, 255]))
  expect(surfaces.snapshot().shmEvictions).toBeGreaterThanOrEqual(1)
  expectFullRefreshRequired(() => surfaces.presentShm(1, packed1x1()))

  // 3. Re-establish base on s1, unmap s2 to free budget for staging, then failed batch [s1=42, s2=invalid 4097px] invalidates s1's texture.
  surfaces.unmap(2)
  surfaces.presentShm(1, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [128, 128, 128, 255]))
  expect(() =>
    surfaces.stageShmRevision(1, 1, [
      { id: 1, frame: makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [42, 42, 42, 255]) },
      {
        id: 2,
        frame: {
          width: DISPLAY_MAX_SURFACE_DIM + 1,
          height: 1,
          format: DisplayPixelFormat.Xrgb8888,
          pixels: new ArrayBuffer((DISPLAY_MAX_SURFACE_DIM + 1) * 4),
        },
      },
    ]),
  ).toThrow("Invalid or excessive SHM surface dimensions")
  expectFullRefreshRequired(() =>
    surfaces.presentShm(
      1,
      makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [200, 200, 200, 255], {
        damage: [{ x: 0, y: 0, width: 1, height: 1 }],
      }),
    ),
  )

  // 4. Size change, format change, and context loss each require a full refresh.
  surfaces.presentShm(1, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [128, 128, 128, 255]))
  expectFullRefreshRequired(() =>
    surfaces.presentShm(
      1,
      makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888, [1, 2, 3, 255], {
        damage: [{ x: 0, y: 0, width: 2, height: 2 }],
      }),
    ),
  )
  expectFullRefreshRequired(() =>
    surfaces.presentShm(
      1,
      makeShmFrame(8, 8, DisplayPixelFormat.Argb8888, [1, 2, 3, 255], {
        damage: [{ x: 0, y: 0, width: 2, height: 2 }],
      }),
    ),
  )
  glMock.setContextLost(true)
  expectFullRefreshRequired(() => surfaces.presentShm(1, packed1x1()))
  glMock.setContextLost(false)
  surfaces.presentShm(1, makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [128, 128, 128, 255]))
  surfaces.presentShm(1, packed1x1())
  surfaces.disposeAll()
})

test("P1-6: healthy display disposal runs worker cleanup while reader gate is open and clears visible canvases", async () => {
  mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const events: string[] = []
  const bridge = createInProcessDisplayWorker({ createScratchCanvas: glMock.createCanvas }, events)
  const owner = createDisplayOwner(() => {}, { worker: () => bridge.worker })

  const v1 = createVisibleOffscreen(1, { events })
  const v2 = createVisibleOffscreen(2, { events })
  const s1 = owner.display.createSurface(mockHtmlCanvas(v1.canvas))
  const s2 = owner.display.createSurface(mockHtmlCanvas(v2.canvas))
  await s1.presentShm(makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888))
  await s2.presentShm(makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888))
  expect(bridge.service()!.snapshot().shmTexturesLive).toBe(2)

  await owner.dispose()
  expect(v1.transfers.at(-1)).toBeNull()
  expect(v2.transfers.at(-1)).toBeNull()
  expect(bridge.service()!.snapshot()).toMatchObject({
    surfaces: 0,
    shmTexturesLive: 0,
    pixelMemoryBytes: 0,
  })
  expect(Atomics.load(new Int32Array(bridge.readerGate()!), 0)).toBe(-1)
  expect(bridge.terminates()).toBe(1)
  expect(events.indexOf("req:dispose")).toBeLessThan(events.indexOf("clear:1"))
  expect(events.indexOf("clear:1")).toBeLessThan(events.indexOf("reply:disposed"))
  expect(events.indexOf("reply:disposed")).toBeLessThan(events.indexOf("terminate"))
})

test("P2-1: unconsumed GPU bitmap is closed when pixel-budget reservation or transfer fails", () => {
  const surfaces = new DisplaySurfaces({ pixelMemoryLimit: 16 })
  let throwTransfer = false
  surfaces.register(1)
  surfaces.attach([
    {
      id: 1,
      canvas: createVisibleOffscreen(1, {
        onTransfer(bitmap) {
          if (bitmap !== null && throwTransfer) throw new Error("transfer failed")
        },
      }).canvas,
    },
  ])

  let budgetClosed = 0
  const overBudgetBitmap = {
    close() {
      budgetClosed++
    },
  } as unknown as ImageBitmap
  expect(() => surfaces.presentBitmap(1, overBudgetBitmap, 4, 4)).toThrow(
    "Display pixel memory limit",
  )
  expect(budgetClosed).toBe(1)

  throwTransfer = true
  let transferClosed = 0
  const transferFailBitmap = {
    close() {
      transferClosed++
    },
  } as unknown as ImageBitmap
  expect(() => surfaces.presentBitmap(1, transferFailBitmap, 2, 2)).toThrow("transfer failed")
  expect(transferClosed).toBe(1)
  expect(surfaces.snapshot().pixelMemoryBytes).toBe(0)
  surfaces.disposeAll()
})

test("R2-P1: unlatched staged revision blocks partial staged and direct updates and invalidates overwritten textures on latch", async () => {
  const { flushRaf } = mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const bridge = createInProcessDisplayWorker({ createScratchCanvas: glMock.createCanvas })
  const owner = createDisplayOwner(() => {}, { worker: () => bridge.worker })
  cleanups.push(() => owner.dispose())

  const s1 = owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(1).canvas))
  const s2 = owner.display.createSurface(mockHtmlCanvas(createVisibleOffscreen(2).canvas))
  await s1.presentShm(makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [128, 128, 128, 255]))
  await s2.presentShm(makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [128, 128, 128, 255]))

  const partial = () =>
    makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [250, 250, 250, 255], {
      damage: [{ x: 0, y: 0, width: 1, height: 1 }],
    })

  // Stage R1 [s1=42, s2=99] without latching.
  const rev1 = owner.display.stageRevision(1, 1, [
    { surface: s1, frame: makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [42, 42, 42, 255]) },
    { surface: s2, frame: makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [99, 99, 99, 255]) },
  ])

  // Partial staged revision and direct partial presentShm against unlatched s1 are rejected.
  await expect(
    owner.display.stageRevision(2, 1, [{ surface: s1, frame: partial() }]),
  ).rejects.toMatchObject({
    name: "DisplayShmError",
    code: DisplayShmErrorCode.fullRefreshRequired,
  })
  await expect(s1.presentShm(partial())).rejects.toMatchObject({
    name: "DisplayShmError",
    code: DisplayShmErrorCode.fullRefreshRequired,
  })

  // A self-contained full-frame revision on s1 succeeds; canceling R1 via s2.unmap() lets R2 latch cleanly.
  const rev2 = owner.display.stageRevision(2, 2, [
    { surface: s1, frame: makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [200, 200, 200, 255]) },
  ])
  s2.unmap()
  await expect(rev1).rejects.toThrow("Surface unmapped")
  flushRaf()
  await expect(rev2).resolves.toMatchObject({ revision: 2, applied: true })

  // After R1 was canceled and invalidated s1's texture, a partial update still requires a full refresh.
  await expect(s1.presentShm(partial())).rejects.toMatchObject({
    name: "DisplayShmError",
    code: DisplayShmErrorCode.fullRefreshRequired,
  })
  await s1.presentShm(makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [200, 200, 200, 255]))
  await expect(s1.presentShm(partial())).resolves.toBeUndefined()

  // Out-of-order full direct present between stage and latch invalidates the texture on latch.
  const rev3 = owner.display.stageRevision(3, 1, [
    { surface: s1, frame: makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [50, 50, 50, 255]) },
  ])
  await s1.presentShm(makeShmFrame(8, 8, DisplayPixelFormat.Xrgb8888, [180, 180, 180, 255]))
  flushRaf()
  await expect(rev3).resolves.toMatchObject({ revision: 1, applied: true })
  await expect(s1.presentShm(partial())).rejects.toMatchObject({
    name: "DisplayShmError",
    code: DisplayShmErrorCode.fullRefreshRequired,
  })
})

test("P1-2: mid-batch install failure in 3-surface latch closes remaining bitmaps and rejects", async () => {
  const { flushRaf } = mockDomEnvironment(cleanups)
  const glMock = createMockWebGl2Factory()
  const bridge = createInProcessDisplayWorker({ createScratchCanvas: glMock.createCanvas })
  const owner = createDisplayOwner(() => {}, { worker: () => bridge.worker })
  cleanups.push(() => owner.dispose())

  const v1 = createVisibleOffscreen(1)
  const v2 = createVisibleOffscreen(2, {
    onTransfer(bitmap) {
      if (bitmap !== null) throw new Error("second surface boom")
    },
  })
  const v3 = createVisibleOffscreen(3)
  const s1 = owner.display.createSurface(mockHtmlCanvas(v1.canvas))
  const s2 = owner.display.createSurface(mockHtmlCanvas(v2.canvas))
  const s3 = owner.display.createSurface(mockHtmlCanvas(v3.canvas))

  const rev = owner.display.stageRevision(1, 1, [
    { surface: s1, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
    { surface: s2, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
    { surface: s3, frame: makeShmFrame(4, 4, DisplayPixelFormat.Xrgb8888) },
  ])
  flushRaf()
  await expect(rev).rejects.toThrow("second surface boom")
  expect(v1.transfers).toHaveLength(1)
  expect(v3.transfers).toHaveLength(0)
  expect(glMock.bitmaps[1]?.closed).toBe(true)
  expect(glMock.bitmaps[2]?.closed).toBe(true)
  expect(bridge.service()!.snapshot()).toMatchObject({ stagedRevisions: 0, stagedPixelBytes: 0 })
})

test("primary GPU open still reports gpuOpened before closed when the guest closes immediately after admission", async () => {
  const wrapWithImmediateGuestClose = (): DisplayGpuModule => ({
    createGpuService(send, options) {
      const inner = createGpuService(send, options)
      return {
        ...inner,
        admitOpen(grantId, open, surfaceIds) {
          const admitted = inner.admitOpen(grantId, open, surfaceIds)
          const control = new Int32Array(open.control)
          if (Atomics.load(control, OpenControl.status) === OpenStatus.open) {
            Atomics.store(control, OpenControl.status, GPU_ERRNO.terminal)
          }
          return admitted
        },
        closeConnection: (grantId, id) => inner.closeConnection(grantId, id),
        revokeGrant: (grantId) => inner.revokeGrant(grantId),
        binding: (request, reply) => inner.binding(request, reply),
        invalidateSurface: (surfaceId) => inner.invalidateSurface(surfaceId),
        isGrantActive: (grantId) => inner.isGrantActive(grantId),
        markGrantRetained: (grantId) => inner.markGrantRetained(grantId),
        snapshot: () => inner.snapshot(),
        dispose: () => inner.dispose(),
      }
    },
  })

  // Direct path (#forwardGpuOpen) when GPU backend is already loaded.
  const directReplies: DisplayServiceReply[] = []
  const direct = new DisplayService((reply) => directReplies.push(reply), {
    access: serviceAccess(),
    root: {},
    gpu: wrapWithImmediateGuestClose(),
  })
  cleanups.push(() => direct.dispose())
  direct.receive({
    type: ServiceMessageType.open,
    grant: 1,
    open: graphicsOpen(1),
    surfaces: [],
    primary: true,
  })
  expect(directReplies).toEqual([
    { type: ServiceMessageType.gpuOpened, grant: 1, id: 1 },
    { type: ServiceMessageType.closed, grant: 1, id: 1 },
  ])

  // Queued lazy-load path (#replayQueuedGpu).
  const lazyReplies: DisplayServiceReply[] = []
  const gpuLoad = deferred<DisplayGpuModule>()
  const lazy = new DisplayService((reply) => lazyReplies.push(reply), {
    access: serviceAccess(),
    root: {},
    loadGpu: () => gpuLoad.promise,
  })
  cleanups.push(() => lazy.dispose())
  lazy.receive({
    type: ServiceMessageType.open,
    grant: 2,
    open: graphicsOpen(1),
    surfaces: [],
    primary: true,
  })
  gpuLoad.resolve(wrapWithImmediateGuestClose())
  await waitForReply(lazyReplies, (reply) => reply.type === ServiceMessageType.closed)
  expect(lazyReplies).toEqual([
    { type: ServiceMessageType.gpuOpened, grant: 2, id: 1 },
    { type: ServiceMessageType.closed, grant: 2, id: 1 },
  ])

  // Negative control: open refused before admission (no GPU root) sends closed only, never gpuOpened.
  const refusedReplies: DisplayServiceReply[] = []
  const refused = new DisplayService((reply) => refusedReplies.push(reply), {
    access: serviceAccess(),
    gpu: wrapWithImmediateGuestClose(),
  })
  cleanups.push(() => refused.dispose())
  refused.receive({
    type: ServiceMessageType.open,
    grant: 3,
    open: graphicsOpen(1),
    surfaces: [],
    primary: true,
  })
  expect(refusedReplies).toEqual([{ type: ServiceMessageType.closed, grant: 3, id: 1 }])
})
