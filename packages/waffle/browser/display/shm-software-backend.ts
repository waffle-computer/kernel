import {
  DisplayPixelFormat,
  DisplayShmError,
  DisplayShmErrorCode,
  type DisplayRect,
  type DisplayShmFrame,
} from "./protocol.js"

export const BYTES_PER_PIXEL = 4
const OPAQUE = 255
const GREEN = 1
const BGRA_RED_OFFSET = 2
const RGBA_BLUE_OFFSET = 2
const ALPHA = 3

const BYTE_MASK = 0xff
const GREEN_WORD_MASK = 0x0000_ff00
const OPAQUE_ALPHA_WORD = 0xff00_0000
const GREEN_WORD_SHIFT = 8
const RED_WORD_SHIFT = 16
const BLUE_WORD_SHIFT = 16
const ALPHA_WORD_SHIFT = 24
const UNROLL_PIXELS = 4
const UNROLL_TAIL_MASK = UNROLL_PIXELS - 1

const RECIP_LUT_SIZE = 256
const RECIP_SHIFT = 16
const RECIP_SCALE = 1 << RECIP_SHIFT
const RECIP_ROUND_HALF = 1 << (RECIP_SHIFT - 1)

const ENDIAN_TEST_WORD = 0x0102_0304
const ENDIAN_LITTLE_LOW_BYTE = 0x04

const IS_LITTLE_ENDIAN = detectLittleEndian()
const RECIP_LUT = buildRecipLut()

function detectLittleEndian(): boolean {
  const probe = new Uint32Array([ENDIAN_TEST_WORD])
  return new Uint8Array(probe.buffer, 0, BYTES_PER_PIXEL)[0] === ENDIAN_LITTLE_LOW_BYTE
}

function buildRecipLut(): Uint32Array {
  const lut = new Uint32Array(RECIP_LUT_SIZE)
  for (let alpha = 1; alpha <= OPAQUE; alpha++) {
    lut[alpha] = Math.ceil((OPAQUE * RECIP_SCALE) / alpha)
  }
  return lut
}

function alignedWordView(data: Uint8ClampedArray): Uint32Array | undefined {
  if (!IS_LITTLE_ENDIAN) return undefined
  if (data.byteOffset % BYTES_PER_PIXEL !== 0) return undefined
  if (data.byteLength % BYTES_PER_PIXEL !== 0) return undefined
  return new Uint32Array(data.buffer, data.byteOffset, data.byteLength / BYTES_PER_PIXEL)
}

export function softwareState(canvas: OffscreenCanvas, scratchBytes: number) {
  const context = canvas.getContext("2d")
  if (!context) {
    throw new DisplayShmError(
      DisplayShmErrorCode.surfaceUnavailable,
      "Neither WebGL2 nor Canvas 2D is available in the display worker",
    )
  }
  return { canvas, scratchBytes, gl: undefined, context }
}

/** ImageData keeps straight RGBA across transfers, which clear the scratch canvas. */
export class SoftwareTexture {
  readonly gl = undefined
  readonly #context: OffscreenCanvasRenderingContext2D
  #image: ImageData
  #imageWords: Uint32Array | undefined

  constructor(context: OffscreenCanvasRenderingContext2D, width: number, height: number) {
    this.#context = context
    this.#image = context.createImageData(width, height)
    this.#imageWords = alignedWordView(this.#image.data)
  }

  resize(width: number, height: number): void {
    this.#image = this.#context.createImageData(width, height)
    this.#imageWords = alignedWordView(this.#image.data)
  }

  upload(frame: DisplayShmFrame, stride: number, startByte: number, rect: DisplayRect): void {
    if (rect.width <= 0 || rect.height <= 0) return
    const opaque = frame.format === DisplayPixelFormat.Xrgb8888
    const dstWords = this.#imageWords
    if (dstWords && canUploadWords(frame.pixels, stride, startByte, rect, this.#image)) {
      uploadAlignedWords(frame.pixels, stride, startByte, rect, dstWords, this.#image.width, opaque)
      return
    }
    uploadByteRows(frame.pixels, stride, startByte, rect, this.#image, opaque)
  }

  draw(): void {
    this.#context.putImageData(this.#image, 0, 0)
  }
}

function canUploadWords(
  pixels: ArrayBuffer,
  stride: number,
  startByte: number,
  rect: DisplayRect,
  image: ImageData,
): boolean {
  if (startByte < 0 || stride < 0) return false
  if (startByte % BYTES_PER_PIXEL !== 0 || stride % BYTES_PER_PIXEL !== 0) return false
  if (rect.x < 0 || rect.y < 0) return false
  if (rect.x + rect.width > image.width || rect.y + rect.height > image.height) return false
  const neededBytes = (rect.height - 1) * stride + rect.width * BYTES_PER_PIXEL
  return startByte + neededBytes <= pixels.byteLength
}

function uploadAlignedWords(
  pixels: ArrayBuffer,
  stride: number,
  startByte: number,
  rect: DisplayRect,
  dstWords: Uint32Array,
  dstWidth: number,
  opaque: boolean,
): void {
  const neededBytes = (rect.height - 1) * stride + rect.width * BYTES_PER_PIXEL
  const srcWords = new Uint32Array(pixels, startByte, neededBytes / BYTES_PER_PIXEL)
  const rowBytes = rect.width * BYTES_PER_PIXEL
  if (rect.x === 0 && rect.width === dstWidth && stride === rowBytes) {
    const count = rect.width * rect.height
    const dstStart = rect.y * dstWidth
    const dstSlice = dstStart === 0 ? dstWords : dstWords.subarray(dstStart, dstStart + count)
    if (opaque) {
      swizzleOpaqueWords(srcWords, dstSlice, count)
      return
    }
    swizzlePremulWords(srcWords, dstSlice, count)
    return
  }
  const strideWords = stride / BYTES_PER_PIXEL
  if (opaque) {
    for (let row = 0; row < rect.height; row++) {
      const srcStart = row * strideWords
      const dstStart = (rect.y + row) * dstWidth + rect.x
      swizzleOpaqueWords(
        srcWords.subarray(srcStart, srcStart + rect.width),
        dstWords.subarray(dstStart, dstStart + rect.width),
        rect.width,
      )
    }
    return
  }
  for (let row = 0; row < rect.height; row++) {
    const srcStart = row * strideWords
    const dstStart = (rect.y + row) * dstWidth + rect.x
    swizzlePremulWords(
      srcWords.subarray(srcStart, srcStart + rect.width),
      dstWords.subarray(dstStart, dstStart + rect.width),
      rect.width,
    )
  }
}

function uploadByteRows(
  pixels: ArrayBuffer,
  stride: number,
  startByte: number,
  rect: DisplayRect,
  image: ImageData,
  opaque: boolean,
): void {
  const source = new Uint8Array(pixels, 0, pixels.byteLength)
  const { data, width } = image
  if (opaque) {
    for (let row = 0; row < rect.height; row++) {
      swizzleOpaqueBytes(
        source,
        startByte + row * stride,
        data,
        ((rect.y + row) * width + rect.x) * BYTES_PER_PIXEL,
        rect.width,
      )
    }
    return
  }
  for (let row = 0; row < rect.height; row++) {
    swizzlePremulBytes(
      source,
      startByte + row * stride,
      data,
      ((rect.y + row) * width + rect.x) * BYTES_PER_PIXEL,
      rect.width,
    )
  }
}

export function swizzleRow(
  source: Uint8Array,
  from: number,
  data: Uint8ClampedArray,
  to: number,
  width: number,
  opaque: boolean,
): void {
  if (width <= 0) return
  const byteLength = width * BYTES_PER_PIXEL
  const srcOffset = source.byteOffset + from
  const dstOffset = data.byteOffset + to
  const aligned =
    IS_LITTLE_ENDIAN &&
    from >= 0 &&
    to >= 0 &&
    from + byteLength <= source.byteLength &&
    to + byteLength <= data.byteLength &&
    srcOffset % BYTES_PER_PIXEL === 0 &&
    dstOffset % BYTES_PER_PIXEL === 0
  if (aligned) {
    const srcWords = new Uint32Array(source.buffer, srcOffset, width)
    const dstWords = new Uint32Array(data.buffer, dstOffset, width)
    if (opaque) {
      swizzleOpaqueWords(srcWords, dstWords, width)
      return
    }
    swizzlePremulWords(srcWords, dstWords, width)
    return
  }
  if (opaque) {
    swizzleOpaqueBytes(source, from, data, to, width)
    return
  }
  swizzlePremulBytes(source, from, data, to, width)
}

function swizzleOpaqueWord(px: number): number {
  return (
    (px & GREEN_WORD_MASK) |
    ((px & BYTE_MASK) << BLUE_WORD_SHIFT) |
    ((px >>> RED_WORD_SHIFT) & BYTE_MASK) |
    OPAQUE_ALPHA_WORD
  )
}

function swizzleOpaqueWords(src: Uint32Array, dst: Uint32Array, count: number): void {
  const unrolledEnd = count - (count & UNROLL_TAIL_MASK)
  let i = 0
  for (; i < unrolledEnd; i += UNROLL_PIXELS) {
    const p0 = src[i]!
    const p1 = src[i + 1]!
    const p2 = src[i + 2]!
    const p3 = src[i + 3]!
    dst[i] = swizzleOpaqueWord(p0)
    dst[i + 1] = swizzleOpaqueWord(p1)
    dst[i + 2] = swizzleOpaqueWord(p2)
    dst[i + 3] = swizzleOpaqueWord(p3)
  }
  for (; i < count; i++) {
    dst[i] = swizzleOpaqueWord(src[i]!)
  }
}

function swizzlePremulWords(src: Uint32Array, dst: Uint32Array, count: number): void {
  const lut = RECIP_LUT
  for (let i = 0; i < count; i++) {
    const px = src[i]!
    const alpha = px >>> ALPHA_WORD_SHIFT
    if (alpha === OPAQUE) {
      dst[i] = swizzleOpaqueWord(px)
      continue
    }
    if (alpha === 0) {
      dst[i] = 0
      continue
    }
    const rec = lut[alpha]!
    const bRaw = px & BYTE_MASK
    const gRaw = (px >>> GREEN_WORD_SHIFT) & BYTE_MASK
    const rRaw = (px >>> RED_WORD_SHIFT) & BYTE_MASK
    const b = unpremultiplyChannel(bRaw, alpha, rec)
    const g = unpremultiplyChannel(gRaw, alpha, rec)
    const r = unpremultiplyChannel(rRaw, alpha, rec)
    dst[i] = r | (g << GREEN_WORD_SHIFT) | (b << BLUE_WORD_SHIFT) | (alpha << ALPHA_WORD_SHIFT)
  }
}

function swizzleOpaqueBytes(
  source: Uint8Array,
  from: number,
  data: Uint8ClampedArray,
  to: number,
  width: number,
): void {
  const end = from + width * BYTES_PER_PIXEL
  for (; from < end; from += BYTES_PER_PIXEL, to += BYTES_PER_PIXEL) {
    data[to] = source[from + BGRA_RED_OFFSET]!
    data[to + GREEN] = source[from + GREEN]!
    data[to + RGBA_BLUE_OFFSET] = source[from]!
    data[to + ALPHA] = OPAQUE
  }
}

function swizzlePremulBytes(
  source: Uint8Array,
  from: number,
  data: Uint8ClampedArray,
  to: number,
  width: number,
): void {
  const lut = RECIP_LUT
  const end = from + width * BYTES_PER_PIXEL
  for (; from < end; from += BYTES_PER_PIXEL, to += BYTES_PER_PIXEL) {
    const alpha = source[from + ALPHA]!
    if (alpha === OPAQUE) {
      data[to] = source[from + BGRA_RED_OFFSET]!
      data[to + GREEN] = source[from + GREEN]!
      data[to + RGBA_BLUE_OFFSET] = source[from]!
      data[to + ALPHA] = OPAQUE
      continue
    }
    if (alpha === 0) {
      data[to] = 0
      data[to + GREEN] = 0
      data[to + RGBA_BLUE_OFFSET] = 0
      data[to + ALPHA] = 0
      continue
    }
    const rec = lut[alpha]!
    const b = source[from]!
    const g = source[from + GREEN]!
    const r = source[from + BGRA_RED_OFFSET]!
    data[to] = unpremultiplyChannel(r, alpha, rec)
    data[to + GREEN] = unpremultiplyChannel(g, alpha, rec)
    data[to + RGBA_BLUE_OFFSET] = unpremultiplyChannel(b, alpha, rec)
    data[to + ALPHA] = alpha
  }
}

function unpremultiplyChannel(channel: number, alpha: number, rec: number): number {
  return channel >= alpha ? OPAQUE : (channel * rec + RECIP_ROUND_HALF) >>> RECIP_SHIFT
}
