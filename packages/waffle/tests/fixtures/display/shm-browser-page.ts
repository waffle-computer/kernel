import {
  createDisplayOwner,
  DisplayShmError,
  DisplayShmErrorCode,
  type DisplayShmFrame,
  type DisplaySurface,
} from "../../../browser/display/owner.js"
import {
  DISPLAY_IMAGE_SURFACE_LIMIT,
  DISPLAY_MAX_SURFACE_DIM,
  DisplayPixelFormat,
} from "../../../browser/display/protocol.js"

function fillBgra(
  width: number,
  height: number,
  color: readonly [number, number, number, number],
  topRowColor?: readonly [number, number, number, number],
): ArrayBuffer {
  const bytes = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const pixel = y === 0 && topRowColor ? topRowColor : color
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4
      bytes[offset] = pixel[0]
      bytes[offset + 1] = pixel[1]
      bytes[offset + 2] = pixel[2]
      bytes[offset + 3] = pixel[3]
    }
  }
  return bytes.buffer
}

function readPixel(canvas: HTMLCanvasElement, x: number, y: number): number[] {
  const probe = document.createElement("canvas")
  probe.width = canvas.width
  probe.height = canvas.height
  const ctx = probe.getContext("2d", { willReadFrequently: true })
  if (!ctx) throw new Error("2D readback context unavailable")
  ctx.clearRect(0, 0, probe.width, probe.height)
  ctx.drawImage(canvas, 0, 0)
  return Array.from(ctx.getImageData(x, y, 1, 1).data)
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

function makeCanvas(width = 8, height = 8): HTMLCanvasElement {
  const element = document.createElement("canvas")
  element.width = width
  element.height = height
  document.body.appendChild(element)
  return element
}

function pixelMatches(actual: number[], expected: number[], tolerance: number): boolean {
  for (let i = 0; i < 4; i++) {
    if (Math.abs((actual[i] ?? 0) - (expected[i] ?? 0)) > tolerance) return false
  }
  return true
}

function assertApprox(actual: number[], expected: number[], tolerance: number, label: string) {
  if (pixelMatches(actual, expected, tolerance)) return
  throw new Error(
    `${label} pixel mismatch: got [${actual.join(",")}] expected [${expected.join(",")}] (tol ${tolerance})`,
  )
}

async function waitForPixel(
  canvas: HTMLCanvasElement,
  x: number,
  y: number,
  expected: number[],
  tolerance: number,
  label: string,
): Promise<number[]> {
  let latest = readPixel(canvas, x, y)
  for (let frame = 0; frame < 10; frame++) {
    if (pixelMatches(latest, expected, tolerance)) return latest
    await nextFrame()
    latest = readPixel(canvas, x, y)
  }
  assertApprox(latest, expected, tolerance, label)
  return latest
}

async function expectRejected(
  promise: Promise<unknown>,
  label: string,
  expectedCode?: DisplayShmErrorCode,
): Promise<void> {
  try {
    await promise
  } catch (error) {
    if (!expectedCode) return
    if (!(error instanceof DisplayShmError) || error.code !== expectedCode) {
      throw new Error(`${label}: expected DisplayShmError(${expectedCode}), got ${String(error)}`)
    }
    return
  }
  throw new Error(`${label}: expected rejection but resolved`)
}

async function verifyUnmapCancelsStagedRevision(
  owner: ReturnType<typeof createDisplayOwner>,
  elements: HTMLCanvasElement[],
) {
  const cA = makeCanvas(8, 8)
  const cB = makeCanvas(8, 8)
  elements.push(cA, cB)
  const sA = owner.display.createSurface(cA)
  const sB = owner.display.createSurface(cB)
  const pending = owner.display.stageRevision(10, 1, [
    {
      surface: sA,
      frame: {
        width: 8,
        height: 8,
        format: DisplayPixelFormat.Xrgb8888,
        pixels: fillBgra(8, 8, [0x00, 0x00, 0xff, 0x00]),
      },
    },
    {
      surface: sB,
      frame: {
        width: 8,
        height: 8,
        format: DisplayPixelFormat.Xrgb8888,
        pixels: fillBgra(8, 8, [0x00, 0xff, 0x00, 0x00]),
      },
    },
  ])
  sA.unmap()
  await expectRejected(pending, "unmap-staged-revision")
  await nextFrame()
  await nextFrame()
  assertApprox(readPixel(cA, 4, 4), [0, 0, 0, 0], 0, "unmap-a-transparent")
  assertApprox(readPixel(cB, 4, 4), [0, 0, 0, 0], 0, "unmap-b-not-latched")
  sA.dispose()
  sB.dispose()
}

async function verifyReplaceAtQuota(
  owner: ReturnType<typeof createDisplayOwner>,
  elements: HTMLCanvasElement[],
) {
  const imageId = 42
  const quotaSurfaces: DisplaySurface[] = []
  const quotaCanvases: HTMLCanvasElement[] = []
  for (let i = 0; i < DISPLAY_IMAGE_SURFACE_LIMIT; i++) {
    const el = makeCanvas(4, 4)
    elements.push(el)
    quotaCanvases.push(el)
    quotaSurfaces.push(owner.display.createSurface(el, { imageId }))
  }
  await owner.display.stageRevision(
    11,
    1,
    quotaSurfaces.map((surface) => ({
      surface,
      frame: {
        width: 4,
        height: 4,
        format: DisplayPixelFormat.Xrgb8888,
        pixels: fillBgra(4, 4, [0x20, 0x40, 0x60, 0x00]),
      },
    })),
  )
  quotaSurfaces.pop()!.dispose()
  const cReplacement = makeCanvas(4, 4)
  elements.push(cReplacement)
  const sReplacement = owner.display.createSurface(cReplacement, { imageId })
  const commit = await owner.display.stageRevision(11, 2, [
    {
      surface: sReplacement,
      frame: {
        width: 4,
        height: 4,
        format: DisplayPixelFormat.Xrgb8888,
        pixels: fillBgra(4, 4, [0xee, 0xdd, 0x11, 0x00]),
      },
    },
  ])
  if (!commit.applied) throw new Error("Quota replacement revision not applied")
  const replacedPixel = await waitForPixel(
    cReplacement,
    2,
    2,
    [0x11, 0xdd, 0xee, 255],
    1,
    "quota-replacement",
  )
  for (const surf of quotaSurfaces) surf.dispose()
  sReplacement.dispose()
  return replacedPixel
}

async function verifyRejectedDirectFrameAndSibling(
  owner: ReturnType<typeof createDisplayOwner>,
  elements: HTMLCanvasElement[],
) {
  const cBad = makeCanvas(8, 8)
  const cGood = makeCanvas(8, 8)
  elements.push(cBad, cGood)
  const sBad = owner.display.createSurface(cBad)
  const sGood = owner.display.createSurface(cGood)
  await sGood.presentShm({
    width: 8,
    height: 8,
    format: DisplayPixelFormat.Xrgb8888,
    pixels: fillBgra(8, 8, [0x00, 0xcc, 0x00, 0x00]),
  })
  await expectRejected(
    sBad.presentShm({
      width: DISPLAY_MAX_SURFACE_DIM + 1,
      height: 1,
      format: DisplayPixelFormat.Xrgb8888,
      pixels: new ArrayBuffer((DISPLAY_MAX_SURFACE_DIM + 1) * 4),
    }),
    "oversized-direct-frame",
    DisplayShmErrorCode.invalidFrame,
  )
  const siblingCommit = await owner.display.stageRevision(12, 1, [
    {
      surface: sGood,
      frame: {
        width: 8,
        height: 8,
        format: DisplayPixelFormat.Xrgb8888,
        pixels: fillBgra(8, 8, [0xee, 0x33, 0x22, 0x00]),
      },
    },
  ])
  if (!siblingCommit.applied) throw new Error("Sibling revision failed after bad direct frame")
  const siblingPixel = await waitForPixel(
    cGood,
    4,
    4,
    [0x22, 0x33, 0xee, 255],
    1,
    "sibling-after-rejected-direct",
  )
  sBad.dispose()
  sGood.dispose()
  return siblingPixel
}

async function verifyFailedBatchInvalidation(
  owner: ReturnType<typeof createDisplayOwner>,
  elements: HTMLCanvasElement[],
) {
  const cBatch1 = makeCanvas(8, 8)
  const cBatch2 = makeCanvas(8, 8)
  elements.push(cBatch1, cBatch2)
  const sBatch1 = owner.display.createSurface(cBatch1)
  const sBatch2 = owner.display.createSurface(cBatch2)
  await owner.display.stageRevision(13, 1, [
    {
      surface: sBatch1,
      frame: {
        width: 8,
        height: 8,
        format: DisplayPixelFormat.Xrgb8888,
        pixels: fillBgra(8, 8, [128, 128, 128, 255]),
      },
    },
  ])
  await waitForPixel(cBatch1, 7, 7, [128, 128, 128, 255], 1, "batch-initial-gray")
  await expectRejected(
    owner.display.stageRevision(13, 2, [
      {
        surface: sBatch1,
        frame: {
          width: 8,
          height: 8,
          format: DisplayPixelFormat.Xrgb8888,
          pixels: fillBgra(8, 8, [42, 42, 42, 255]),
        },
      },
      {
        surface: sBatch2,
        frame: {
          width: DISPLAY_MAX_SURFACE_DIM + 1,
          height: 1,
          format: DisplayPixelFormat.Xrgb8888,
          pixels: new ArrayBuffer((DISPLAY_MAX_SURFACE_DIM + 1) * 4),
        },
      },
    ]),
    "failed-batch-stage",
    DisplayShmErrorCode.invalidFrame,
  )
  await expectRejected(
    owner.display.stageRevision(13, 3, [
      {
        surface: sBatch1,
        frame: {
          width: 8,
          height: 8,
          format: DisplayPixelFormat.Xrgb8888,
          pixels: fillBgra(8, 8, [255, 255, 255, 255]),
          damage: [{ x: 0, y: 0, width: 1, height: 1 }],
        },
      },
    ]),
    "partial-after-failed-batch",
    DisplayShmErrorCode.fullRefreshRequired,
  )
  await nextFrame()
  assertApprox(readPixel(cBatch1, 7, 7), [128, 128, 128, 255], 1, "batch-rejected-no-leak")
  sBatch1.dispose()
  sBatch2.dispose()
}

async function verifyLruEvictionPartialRejection(
  tightWorkerUrl: string,
  elements: HTMLCanvasElement[],
) {
  const tightOwner = createDisplayOwner(() => {}, { worker: `${tightWorkerUrl}?limit=1100` })
  try {
    const c1 = makeCanvas(8, 8)
    const c2 = makeCanvas(8, 8)
    elements.push(c1, c2)
    const s1 = tightOwner.display.createSurface(c1)
    const s2 = tightOwner.display.createSurface(c2)
    await s1.presentShm({
      width: 8,
      height: 8,
      format: DisplayPixelFormat.Xrgb8888,
      pixels: fillBgra(8, 8, [128, 128, 128, 255]),
    })
    await waitForPixel(c1, 7, 7, [128, 128, 128, 255], 1, "lru-initial-gray")
    await s2.presentShm({
      width: 8,
      height: 8,
      format: DisplayPixelFormat.Xrgb8888,
      pixels: fillBgra(8, 8, [200, 100, 50, 255]),
    })
    await expectRejected(
      s1.presentShm({
        width: 8,
        height: 8,
        format: DisplayPixelFormat.Xrgb8888,
        pixels: new Uint8Array([255, 255, 255, 255]).buffer,
        packedRects: [{ x: 0, y: 0, width: 1, height: 1, byteOffset: 0, stride: 4 }],
      }),
      "packed-after-lru-eviction",
      DisplayShmErrorCode.fullRefreshRequired,
    )
    await nextFrame()
    const cornerAfterEvict = readPixel(c1, 7, 7)
    assertApprox(cornerAfterEvict, [128, 128, 128, 255], 1, "lru-evicted-corner-not-black")
    return cornerAfterEvict
  } finally {
    await tightOwner.dispose()
  }
}

async function verifyHealthyShutdownClearsCanvas(workerUrl: string, elements: HTMLCanvasElement[]) {
  const shutdownOwner = createDisplayOwner(() => {}, { worker: workerUrl })
  const cShutdown = makeCanvas(8, 8)
  elements.push(cShutdown)
  const sShutdown = shutdownOwner.display.createSurface(cShutdown)
  await shutdownOwner.display.stageRevision(1, 1, [
    {
      surface: sShutdown,
      frame: {
        width: 8,
        height: 8,
        format: DisplayPixelFormat.Xrgb8888,
        pixels: fillBgra(8, 8, [128, 128, 128, 255]),
      },
    },
  ])
  await waitForPixel(cShutdown, 4, 4, [128, 128, 128, 255], 1, "shutdown-before-dispose")
  await shutdownOwner.dispose()
  for (let i = 0; i < 5; i++) await nextFrame()
  const afterShutdown = readPixel(cShutdown, 4, 4)
  assertApprox(afterShutdown, [0, 0, 0, 0], 0, "shutdown-cleared-canvas")
  return afterShutdown
}

/** @browserEntry */
export async function runDisplayShmBrowserTest(workerUrl: string, tightWorkerUrl: string) {
  const owner = createDisplayOwner(() => {}, { worker: workerUrl })
  const elements: HTMLCanvasElement[] = []
  try {
    // 1. XRGB8888 opaque (with X=0) + Y orientation check (row 0 vs row 7) via rAF revision latch.
    const c1 = makeCanvas(8, 8)
    elements.push(c1)
    const s1 = owner.display.createSurface(c1)
    const xrgbFrame: DisplayShmFrame = {
      width: 8,
      height: 8,
      format: DisplayPixelFormat.Xrgb8888,
      pixels: fillBgra(8, 8, [0x33, 0x77, 0xcc, 0x00], [0xee, 0x44, 0x11, 0x00]),
    }
    const commit1 = await owner.display.stageRevision(1, 1, [{ surface: s1, frame: xrgbFrame }])
    if (!commit1.applied || commit1.latchedRevision !== 1)
      throw new Error(`Unexpected commit1: ${JSON.stringify(commit1)}`)
    await nextFrame()
    const topLeftXrgb = readPixel(c1, 0, 0)
    const bottomLeftXrgb = readPixel(c1, 0, 7)
    assertApprox(topLeftXrgb, [0x11, 0x44, 0xee, 255], 1, "xrgb-top-left")
    assertApprox(bottomLeftXrgb, [0xcc, 0x77, 0x33, 255], 1, "xrgb-bottom-left")

    // 2. Partial damage (texSubImage2D) retains untouched pixels and updates only (2, 2, 4, 4).
    const damageFrame: DisplayShmFrame = {
      width: 8,
      height: 8,
      format: DisplayPixelFormat.Xrgb8888,
      pixels: fillBgra(8, 8, [0xe0, 0x90, 0x40, 0x00]),
      damage: [{ x: 2, y: 2, width: 4, height: 4 }],
    }
    const commit2 = await owner.display.stageRevision(1, 2, [{ surface: s1, frame: damageFrame }])
    if (!commit2.applied) throw new Error("Partial damage commit not applied")
    await nextFrame()
    const retainedCorner = readPixel(c1, 0, 7)
    const damagedCenter = readPixel(c1, 3, 3)
    assertApprox(retainedCorner, [0xcc, 0x77, 0x33, 255], 1, "partial-damage-retained")
    assertApprox(damagedCenter, [0x40, 0x90, 0xe0, 255], 1, "partial-damage-updated")

    // 3. Premultiplied ARGB8888 preservation: [B=128, G=64, R=0, A=128] -> unpremultiplied [0, 128, 255, 128].
    const c2 = makeCanvas(8, 8)
    elements.push(c2)
    const s2 = owner.display.createSurface(c2)
    const argbFrame: DisplayShmFrame = {
      width: 8,
      height: 8,
      format: DisplayPixelFormat.Argb8888,
      pixels: fillBgra(8, 8, [128, 64, 0, 128]),
    }
    await owner.display.stageRevision(2, 1, [{ surface: s2, frame: argbFrame }])
    await nextFrame()
    const argbPixel = readPixel(c2, 4, 4)
    assertApprox(argbPixel, [0, 128, 255, 128], 3, "argb-premultiplied")

    // 4. DPR / size change: resize s1 from 8x8 to 16x12 via rAF latch.
    const resizedFrame: DisplayShmFrame = {
      width: 16,
      height: 12,
      format: DisplayPixelFormat.Xrgb8888,
      pixels: fillBgra(16, 12, [0x22, 0xdd, 0x55, 0x00]),
    }
    await owner.display.stageRevision(1, 3, [{ surface: s1, frame: resizedFrame }])
    await nextFrame()
    if (c1.width !== 16 || c1.height !== 12)
      throw new Error(`Expected resized 16x12 canvas, got ${c1.width}x${c1.height}`)
    const resizedPixel = readPixel(c1, 15, 11)
    assertApprox(resizedPixel, [0x55, 0xdd, 0x22, 255], 1, "dpr-resized")

    // 5. > 16 software surfaces (20 simultaneous surfaces total).
    const extraSurfaces = [s1, s2]
    const extraCanvases = [c1, c2]
    for (let i = 0; i < 18; i++) {
      const el = makeCanvas(4, 4)
      elements.push(el)
      const surf = owner.display.createSurface(el, { imageId: 1 })
      extraSurfaces.push(surf)
      extraCanvases.push(el)
    }
    const batchUpdates = extraSurfaces.slice(2).map((surface, idx) => ({
      surface,
      frame: {
        width: 4,
        height: 4,
        format: DisplayPixelFormat.Xrgb8888,
        pixels: fillBgra(4, 4, [10 + idx * 5, 200, 30 + idx * 5, 0]),
      },
    }))
    await owner.display.stageRevision(3, 1, batchUpdates)
    await nextFrame()
    const twentiethPixel = readPixel(extraCanvases[19]!, 2, 2)
    assertApprox(twentiethPixel, [30 + 17 * 5, 200, 10 + 17 * 5, 255], 1, "surface-20")

    // 6. Disposal clears retained pixels to transparent (0, 0, 0, 0).
    s1.dispose()
    await nextFrame()
    await nextFrame()
    const clearedPixel = readPixel(c1, 0, 0)
    assertApprox(clearedPixel, [0, 0, 0, 0], 0, "disposed-clear")

    for (const surf of extraSurfaces.slice(1)) surf.dispose()

    // 7. Regression coverage for all R1 P1 display scenarios in real Chromium.
    await verifyUnmapCancelsStagedRevision(owner, elements)
    const replacedPixel = await verifyReplaceAtQuota(owner, elements)
    const siblingPixel = await verifyRejectedDirectFrameAndSibling(owner, elements)
    await verifyFailedBatchInvalidation(owner, elements)
    const cornerAfterEvict = await verifyLruEvictionPartialRejection(tightWorkerUrl, elements)
    const afterShutdown = await verifyHealthyShutdownClearsCanvas(workerUrl, elements)

    return {
      status: "passed",
      surfaceCount: extraSurfaces.length,
      topLeftXrgb,
      bottomLeftXrgb,
      retainedCorner,
      damagedCenter,
      argbPixel,
      resizedPixel,
      twentiethPixel,
      clearedPixel,
      replacedPixel,
      siblingPixel,
      cornerAfterEvict,
      afterShutdown,
    }
  } finally {
    await owner.dispose()
    for (const el of elements) el.remove()
  }
}
