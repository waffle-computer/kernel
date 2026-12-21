import { expect, test } from "bun:test"
import {
  DisplayPixelFormat,
  DisplayShmError,
  DisplayShmErrorCode,
  type DisplayShmFrame,
} from "../browser/display/protocol.js"
import {
  BYTES_PER_PIXEL,
  SoftwareTexture,
  swizzleRow,
} from "../browser/display/shm-software-backend.js"
import { ShmPresenter } from "../browser/display/shm-presenter.js"
import { DisplayService } from "../browser/display/service.js"
import {
  ServiceMessageType,
  type DisplayServiceReply,
} from "../browser/display/service-protocol.js"
import { serviceAccess } from "./fixtures/gpu/service-access.js"
import {
  createMockWebGl2Factory,
  createVisibleOffscreen,
  makeShmFrame,
} from "./fixtures/display/mock-display.js"

const { Xrgb8888, Argb8888 } = DisplayPixelFormat

function budgetedPresenter(
  createCanvas: (width: number, height: number) => OffscreenCanvas,
  limit = 1024,
) {
  const memory = {
    used: 0,
    limit,
    reserve(bytes: number, protectedSurfaceId?: number) {
      // Under pressure, ask for the whole allocation even if a smaller eviction suffices.
      if (this.used + bytes > this.limit) presenter.reclaim(bytes, protectedSurfaceId)
      if (this.used + bytes > this.limit) throw new RangeError("Over budget")
      this.used += bytes
    },
    release(bytes: number) {
      this.used -= bytes
    },
  }
  const presenter = new ShmPresenter({ memory, createCanvas })
  return { presenter, memory }
}

function softwareCanvas(available = true) {
  const contexts: string[] = []
  const images: ImageData[] = []
  const context = {
    failDraw: false,
    createImageData(width: number, height: number) {
      return { width, height, data: new Uint8ClampedArray(width * height * 4) }
    },
    putImageData(image: ImageData, x: number, y: number) {
      expect([x, y]).toEqual([0, 0])
      if (context.failDraw) throw new Error("Draw failed")
      images.push(image)
    },
  }
  function createCanvas(width: number, height: number) {
    const canvas = {
      width,
      height,
      getContext(kind: string) {
        contexts.push(kind)
        return available && kind === "2d" ? context : null
      },
      transferToImageBitmap() {
        return { width: canvas.width, height: canvas.height, close() {} }
      },
    }
    return canvas as unknown as OffscreenCanvas
  }
  return { createCanvas, contexts, images, context }
}

function softwarePresenter() {
  const canvas = softwareCanvas()
  return { ...canvas, ...budgetedPresenter(canvas.createCanvas) }
}

function patch(): DisplayShmFrame {
  return {
    width: 2,
    height: 2,
    format: Xrgb8888,
    pixels: new Uint8Array([3, 2, 1, 0]).buffer,
    packedRects: [{ x: 0, y: 0, width: 1, height: 1, stride: 4, byteOffset: 0 }],
  }
}

function expectRefresh(action: () => ImageBitmap) {
  expect(action).toThrow(expect.objectContaining({ code: DisplayShmErrorCode.fullRefreshRequired }))
}

test("2D shares one scratch canvas and writes straight RGBA, including zero and clamped alpha cases", () => {
  const { presenter, contexts, images, memory } = softwarePresenter()
  presenter.render(1, makeShmFrame(1, 1, Xrgb8888, [11, 22, 33, 0])).close()
  expect(Array.from(images[0]!.data)).toEqual([33, 22, 11, 255])
  presenter
    .render(2, {
      width: 4,
      height: 1,
      format: Argb8888,
      pixels: new Uint8Array([9, 8, 7, 0, 128, 64, 0, 128, 17, 1, 2, 3, 11, 22, 33, 255]).buffer,
    })
    .close()
  expect(Array.from(images[1]!.data)).toEqual([
    0, 0, 0, 0, 0, 128, 255, 128, 170, 85, 255, 3, 33, 22, 11, 255,
  ])
  expect(contexts).toEqual(["webgl2", "2d"])
  expect(memory.used).toBe(36)
  presenter.dispose()
  expect(memory.used).toBe(0)
})

test("2D updates clipped packed pixels and strided damage in place without overwriting neighbors", () => {
  const { presenter, images } = softwarePresenter()
  presenter.render(1, makeShmFrame(2, 2, Xrgb8888, [1, 2, 3, 0], { stride: 12 })).close()
  const pixels = new Uint8Array(24)
  pixels.set([4, 5, 6, 0], 8)
  pixels.set([7, 8, 9, 0], 20)
  presenter
    .render(1, {
      ...patch(),
      pixels: pixels.buffer,
      packedRects: [{ x: -1, y: 0, width: 2, height: 2, stride: 12, byteOffset: 4 }],
    })
    .close()
  expect(Array.from(images[1]!.data)).toEqual([
    6, 5, 4, 255, 3, 2, 1, 255, 9, 8, 7, 255, 3, 2, 1, 255,
  ])
  presenter
    .render(
      1,
      makeShmFrame(2, 2, Xrgb8888, [11, 22, 33, 0], {
        stride: 16,
        damage: [
          { x: 1, y: 1, width: 3, height: 3 },
          { x: 2, y: 2, width: 1, height: 1 },
        ],
      }),
    )
    .close()
  expect(images[2]).toBe(images[0])
  expect(Array.from(images[2]!.data)).toEqual([
    6, 5, 4, 255, 3, 2, 1, 255, 9, 8, 7, 255, 33, 22, 11, 255,
  ])
  expect(presenter.snapshot()).toEqual({
    shmTexturesLive: 1,
    shmTextureBytes: 16,
    shmScratchBytes: 16,
    shmUploads: 1,
    shmPartialUploads: 2,
    shmDraws: 3,
    shmEvictions: 0,
  })
  presenter.dispose()
})

test("2D requires a complete frame after resize, format change, unlatched revisions and invalidation", () => {
  const { presenter, images, memory } = softwarePresenter()
  expectRefresh(() => presenter.render(1, patch()))
  presenter.render(1, makeShmFrame(2, 2, Xrgb8888)).close()
  const version = presenter.textureVersion(1)
  expectRefresh(() => presenter.render(1, patch(), { requireComplete: true }))
  expectRefresh(() => presenter.render(1, { ...patch(), format: Argb8888 }))
  expectRefresh(() => presenter.render(1, { ...patch(), width: 3 }))
  expect(presenter.textureVersion(1)).toBe(version)
  const resized = presenter.render(1, makeShmFrame(3, 2, Xrgb8888, [4, 5, 6, 0]))
  expect([resized.width, resized.height]).toEqual([3, 2])
  resized.close()
  expect(images[1]).not.toBe(images[0])
  expect(Array.from(images[1]!.data.slice(-4))).toEqual([6, 5, 4, 255])
  expect(memory.used).toBe(48)
  expect(presenter.textureVersion(1)).toBeGreaterThan(version)
  presenter.invalidateSurface(1)
  expect(presenter.textureVersion(1)).toBe(0)
  expect(memory.used).toBe(4)
  expectRefresh(() => presenter.render(1, { ...patch(), width: 3 }))
  presenter.dispose()
  expect(memory.used).toBe(0)
})

test("2D reclaims the least recently used base, honors protection and refunds retained storage", () => {
  const { presenter, memory } = softwarePresenter()
  for (const id of [1, 2, 3]) presenter.render(id, makeShmFrame(2, 2, Xrgb8888)).close()
  presenter.render(1, patch()).close()
  expect(presenter.reclaim(16, 2)).toBe(16)
  expectRefresh(() => presenter.render(3, patch()))
  expect(presenter.reclaim(16)).toBe(16)
  expectRefresh(() => presenter.render(2, patch()))
  expect(memory.used).toBe(32)
  expect(presenter.snapshot().shmEvictions).toBe(2)
  presenter.render(1, patch()).close()
  presenter.releaseSurface(1)
  expect(memory.used).toBe(4)
  presenter.dispose()
  expect(memory.used).toBe(0)
})

for (const [backend, factory] of [
  ["Canvas 2D", softwareCanvas],
  ["WebGL2", createMockWebGl2Factory],
] as const) {
  test(`${backend} keeps the 3x3 scratch canvas when allocation evicts the last base`, () => {
    const { presenter, memory } = budgetedPresenter(factory().createCanvas, 72)
    presenter.render(1, makeShmFrame(2, 2, Xrgb8888)).close()
    const bitmap = presenter.render(2, makeShmFrame(3, 3, Xrgb8888))
    expect([bitmap.width, bitmap.height]).toEqual([3, 3])
    bitmap.close()
    expect(presenter.snapshot()).toMatchObject({
      shmEvictions: 1,
      shmScratchBytes: 36,
      shmTextureBytes: 36,
    })
    expect(memory.used).toBe(72)
    expect(presenter.reclaim(72)).toBe(68)
    expect(memory.used).toBe(4)
    presenter.dispose()
    expect(memory.used).toBe(0)
  })

  test(`${backend} rejects a 3x3 frame when only a shrunken scratch would fit`, () => {
    const { presenter, memory } = budgetedPresenter(factory().createCanvas, 68)
    const frame = makeShmFrame(3, 3, Xrgb8888)
    expect(() => presenter.render(1, frame)).toThrow("Over budget")
    expect(presenter.snapshot()).toMatchObject({ shmScratchBytes: 4, shmTextureBytes: 0 })
    expect(memory.used).toBe(4)
    presenter.render(1, makeShmFrame(2, 2, Xrgb8888)).close()
    const version = presenter.textureVersion(1)
    expect(() => presenter.render(1, frame)).toThrow("Over budget")
    expect(presenter.textureVersion(1)).toBe(version)
    expect(presenter.snapshot()).toMatchObject({ shmScratchBytes: 36, shmTextureBytes: 16 })
    expect(memory.used).toBe(52)
    presenter.dispose()
    expect(memory.used).toBe(0)
  })
}

test("missing display contexts refund scratch and report surface-unavailable", () => {
  const { createCanvas, contexts } = softwareCanvas(false)
  const { presenter, memory } = budgetedPresenter(createCanvas)
  try {
    presenter.render(1, makeShmFrame(2, 2, Xrgb8888))
    throw new Error("Expected missing display contexts to reject the frame")
  } catch (error) {
    expect(error).toBeInstanceOf(DisplayShmError)
    expect(error).toMatchObject({ code: DisplayShmErrorCode.surfaceUnavailable })
  }
  expect(contexts).toEqual(["webgl2", "2d"])
  expect(memory.used).toBe(0)
  presenter.dispose()
})

test("DisplayService reports surface-unavailable when both scratch contexts are missing", async () => {
  const replies: DisplayServiceReply[] = []
  const service = new DisplayService((message) => replies.push(message), {
    access: serviceAccess(),
    createScratchCanvas: softwareCanvas(false).createCanvas,
  })
  try {
    service.receive({ type: ServiceMessageType.surfaceRegister, id: 1 })
    service.receive({
      type: ServiceMessageType.surfaceAttach,
      surfaces: [{ id: 1, canvas: createVisibleOffscreen(1).canvas }],
    })
    service.receive({
      type: ServiceMessageType.shmPresent,
      id: 1,
      frame: makeShmFrame(2, 2, Xrgb8888),
    })
    expect(replies).toMatchObject([
      {
        type: ServiceMessageType.shmPresentFailed,
        code: DisplayShmErrorCode.surfaceUnavailable,
      },
    ])
    expect(service.snapshot().pixelMemoryBytes).toBe(0)
  } finally {
    await service.dispose()
  }
})

test("2D drops a failed partial draw and accepts a complete packed refresh", () => {
  const { presenter, memory, context, images } = softwarePresenter()
  presenter.render(1, makeShmFrame(2, 2, Xrgb8888)).close()
  context.failDraw = true
  expect(() => presenter.render(1, patch())).toThrow("Draw failed")
  expect(memory.used).toBe(4)
  context.failDraw = false
  expectRefresh(() => presenter.render(1, patch()))
  presenter
    .render(
      1,
      makeShmFrame(2, 2, Xrgb8888, [3, 2, 1, 0], {
        packedRects: [{ x: 0, y: 0, width: 2, height: 2, stride: 8, byteOffset: 0 }],
      }),
    )
    .close()
  expect(Array.from(images[1]!.data.slice(-4))).toEqual([1, 2, 3, 255])
  expect(presenter.snapshot()).toMatchObject({ shmUploads: 2, shmPartialUploads: 2, shmDraws: 2 })
  presenter.dispose()
  expect(memory.used).toBe(0)
})

function referenceStraight(channel: number, alpha: number): number {
  if (alpha === 255) return channel
  if (alpha === 0) return 0
  return Math.min(255, Math.round((channel * 255) / alpha))
}

function referenceSwizzleRow(
  source: Uint8Array,
  from: number,
  data: Uint8ClampedArray,
  to: number,
  width: number,
  opaque: boolean,
): void {
  const end = from + width * BYTES_PER_PIXEL
  for (; from < end; from += BYTES_PER_PIXEL, to += BYTES_PER_PIXEL) {
    const alpha = opaque ? 255 : source[from + 3]!
    data[to] = referenceStraight(source[from + 2]!, alpha)
    data[to + 1] = referenceStraight(source[from + 1]!, alpha)
    data[to + 2] = referenceStraight(source[from]!, alpha)
    data[to + 3] = alpha
  }
}

function buildExhaustivePairs(): Uint8Array<ArrayBuffer> {
  const pairs = new Uint8Array(256 * 256 * BYTES_PER_PIXEL)
  let offset = 0
  for (let alpha = 0; alpha < 256; alpha++) {
    for (let channel = 0; channel < 256; channel++) {
      pairs[offset] = channel
      pairs[offset + 1] = (channel + 73) & 0xff
      pairs[offset + 2] = 255 - channel
      pairs[offset + 3] = alpha
      offset += BYTES_PER_PIXEL
    }
  }
  return pairs
}

function countByteMismatches(actual: Uint8ClampedArray, expected: Uint8ClampedArray): number {
  let mismatches = 0
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) mismatches++
  }
  return mismatches
}

function makeDirectSoftwareContext(imageByteOffset = 0) {
  let image: ImageData | undefined
  const context = {
    createImageData(width: number, height: number) {
      const byteLength = width * height * BYTES_PER_PIXEL
      const backing = new ArrayBuffer(imageByteOffset + byteLength)
      image = {
        width,
        height,
        data: new Uint8ClampedArray(backing, imageByteOffset, byteLength),
      } as ImageData
      return image
    },
    putImageData() {},
  } as unknown as OffscreenCanvasRenderingContext2D
  return { context, image: () => image! }
}

test("swizzleRow and SoftwareTexture match reference across all 65,536 (channel, alpha) pairs", () => {
  const pairs = buildExhaustivePairs()
  const pixelCount = 256 * 256

  for (const opaque of [true, false]) {
    const expected = new Uint8ClampedArray(pairs.byteLength)
    referenceSwizzleRow(pairs, 0, expected, 0, pixelCount, opaque)

    // Aligned Uint32Array word path via swizzleRow
    const alignedOut = new Uint8ClampedArray(pairs.byteLength)
    swizzleRow(pairs, 0, alignedOut, 0, pixelCount, opaque)
    expect(countByteMismatches(alignedOut, expected)).toBe(0)

    // Unaligned byte fallback path via swizzleRow (both source and destination shifted)
    const unalignedSrc = new Uint8Array(pairs.byteLength + 3)
    unalignedSrc.set(pairs, 1)
    const unalignedDst = new Uint8ClampedArray(pairs.byteLength + 3)
    swizzleRow(unalignedSrc, 1, unalignedDst, 2, pixelCount, opaque)
    expect(countByteMismatches(unalignedDst.subarray(2, 2 + pairs.byteLength), expected)).toBe(0)

    // Contiguous full-frame word path via SoftwareTexture.upload
    const direct = makeDirectSoftwareContext(0)
    const tex = new SoftwareTexture(direct.context, 256, 256)
    const format = opaque ? Xrgb8888 : Argb8888
    tex.upload(
      { width: 256, height: 256, format, pixels: pairs.buffer.slice(0) },
      256 * BYTES_PER_PIXEL,
      0,
      { x: 0, y: 0, width: 256, height: 256 },
    )
    expect(countByteMismatches(direct.image().data, expected)).toBe(0)
  }
})

function mixedAlpha(index: number): number {
  const bucket = index % 3
  if (bucket === 0) return 255
  if (bucket === 1) return 0
  return ((index * 37) % 253) + 1
}

function buildMixedRow(width: number): Uint8Array<ArrayBuffer> {
  const raw = new Uint8Array(width * BYTES_PER_PIXEL)
  for (let px = 0; px < width; px++) {
    const i = px * BYTES_PER_PIXEL
    raw[i] = (px * 53) & 0xff
    raw[i + 1] = (px * 97 + 19) & 0xff
    raw[i + 2] = (px * 131 + 7) & 0xff
    raw[i + 3] = mixedAlpha(px)
  }
  return raw
}

function buildStridedRectPixels(
  startByte: number,
  stride: number,
  rectW: number,
  rectH: number,
): Uint8Array<ArrayBuffer> {
  const pixels = new Uint8Array(startByte + rectH * stride)
  for (let row = 0; row < rectH; row++) {
    for (let col = 0; col < rectW; col++) {
      const p = startByte + row * stride + col * BYTES_PER_PIXEL
      pixels[p] = (row * 40 + col * 11) & 0xff
      pixels[p + 1] = (row * 25 + col * 37) & 0xff
      pixels[p + 2] = (row * 60 + col * 19) & 0xff
      pixels[p + 3] = mixedAlpha(col + 1)
    }
  }
  return pixels
}

function referenceUploadRect(
  pixels: Uint8Array,
  startByte: number,
  stride: number,
  surfaceW: number,
  expected: Uint8ClampedArray,
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  opaque: boolean,
): void {
  for (let row = 0; row < rect.height; row++) {
    referenceSwizzleRow(
      pixels,
      startByte + row * stride,
      expected,
      ((rect.y + row) * surfaceW + rect.x) * BYTES_PER_PIXEL,
      rect.width,
      opaque,
    )
  }
}

function verifySwizzleWidth(width: number, opaque: boolean): void {
  const raw = buildMixedRow(width)
  const expected = new Uint8ClampedArray(raw.byteLength)
  referenceSwizzleRow(raw, 0, expected, 0, width, opaque)

  const alignedOut = new Uint8ClampedArray(raw.byteLength)
  swizzleRow(raw, 0, alignedOut, 0, width, opaque)
  expect(Array.from(alignedOut)).toEqual(Array.from(expected))

  const shiftedBuf = new ArrayBuffer(raw.byteLength + 5)
  const shiftedView = new Uint8Array(shiftedBuf, 3, raw.byteLength)
  shiftedView.set(raw)
  const shiftedOutBuf = new ArrayBuffer(raw.byteLength + 5)
  const shiftedOut = new Uint8ClampedArray(shiftedOutBuf, 1, raw.byteLength)
  swizzleRow(shiftedView, 0, shiftedOut, 0, width, opaque)
  expect(Array.from(shiftedOut)).toEqual(Array.from(expected))
}

function verifyTextureGeometryCase(format: DisplayShmFrame["format"], opaque: boolean): void {
  const sentinel = 0xa5
  const surfaceW = 7
  const surfaceH = 5
  const rectW = 5
  const rectH = 3
  const stride = 28
  const startByte = 12
  const rect = { x: 1, y: 1, width: rectW, height: rectH }
  const pixels = buildStridedRectPixels(startByte, stride, rectW, rectH)

  // 1. Aligned strided partial damage rect + full-width non-zero-y band upload
  const aligned = makeDirectSoftwareContext(0)
  const tex = new SoftwareTexture(aligned.context, surfaceW, surfaceH)
  aligned.image().data.fill(sentinel)

  const expected = new Uint8ClampedArray(surfaceW * surfaceH * BYTES_PER_PIXEL)
  expected.fill(sentinel)
  referenceUploadRect(pixels, startByte, stride, surfaceW, expected, rect, opaque)
  tex.upload(
    { width: surfaceW, height: surfaceH, format, pixels: pixels.buffer },
    stride,
    startByte,
    rect,
  )
  expect(Array.from(aligned.image().data)).toEqual(Array.from(expected))

  // Full-width band at y = 4 (contiguous path with non-zero destination offset)
  const bandPixels = buildMixedRow(surfaceW)
  const bandRect = { x: 0, y: 4, width: surfaceW, height: 1 }
  referenceSwizzleRow(bandPixels, 0, expected, 4 * surfaceW * BYTES_PER_PIXEL, surfaceW, opaque)
  tex.upload(
    { width: surfaceW, height: surfaceH, format, pixels: bandPixels.buffer },
    surfaceW * BYTES_PER_PIXEL,
    0,
    bandRect,
  )
  expect(Array.from(aligned.image().data)).toEqual(Array.from(expected))

  // Zero-width and zero-height rects must be no-ops
  tex.upload(
    { width: surfaceW, height: surfaceH, format, pixels: pixels.buffer },
    stride,
    startByte,
    { x: 0, y: 0, width: 0, height: 2 },
  )
  tex.upload(
    { width: surfaceW, height: surfaceH, format, pixels: pixels.buffer },
    stride,
    startByte,
    { x: 0, y: 0, width: 2, height: 0 },
  )
  expect(Array.from(aligned.image().data)).toEqual(Array.from(expected))

  // 2. Unaligned startByte + unaligned stride + unaligned ImageData backing fallback
  const unaligned = makeDirectSoftwareContext(2)
  const unalignedTex = new SoftwareTexture(unaligned.context, surfaceW, surfaceH)
  unaligned.image().data.fill(sentinel)
  const oddStart = 3
  const oddStride = rectW * BYTES_PER_PIXEL + 2
  const oddPixels = new Uint8Array(oddStart + rectH * oddStride)
  for (let row = 0; row < rectH; row++) {
    const srcStart = startByte + row * stride
    oddPixels.set(
      pixels.subarray(srcStart, srcStart + rectW * BYTES_PER_PIXEL),
      oddStart + row * oddStride,
    )
  }
  const oddExpected = new Uint8ClampedArray(surfaceW * surfaceH * BYTES_PER_PIXEL)
  oddExpected.fill(sentinel)
  referenceUploadRect(oddPixels, oddStart, oddStride, surfaceW, oddExpected, rect, opaque)
  unalignedTex.upload(
    { width: surfaceW, height: surfaceH, format, pixels: oddPixels.buffer },
    oddStride,
    oddStart,
    rect,
  )
  expect(Array.from(unaligned.image().data)).toEqual(Array.from(oddExpected))
}

test("swizzleRow handles unroll tails, mixed alpha rows, and unaligned view offsets", () => {
  const widths = [1, 2, 3, 4, 5, 6, 7, 8, 9]
  for (const width of widths) {
    verifySwizzleWidth(width, true)
    verifySwizzleWidth(width, false)
  }
})

test("SoftwareTexture handles strided rows, partial damage, band uploads, unaligned offsets, and zero-area rects", () => {
  verifyTextureGeometryCase(Xrgb8888, true)
  verifyTextureGeometryCase(Argb8888, false)

  const sentinel = 0xa5
  const src = new Uint8Array([1, 2, 3, 255])
  const dst = new Uint8ClampedArray([sentinel, sentinel, sentinel, sentinel])
  swizzleRow(src, 0, dst, 0, 0, true)
  swizzleRow(src, 0, dst, 0, 0, false)
  expect(Array.from(dst)).toEqual([sentinel, sentinel, sentinel, sentinel])
})
