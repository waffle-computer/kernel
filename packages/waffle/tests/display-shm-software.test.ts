import { expect, test } from "bun:test"
import {
  DisplayPixelFormat,
  DisplayShmError,
  DisplayShmErrorCode,
  type DisplayShmFrame,
} from "../browser/display/protocol.js"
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
