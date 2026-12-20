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

  constructor(context: OffscreenCanvasRenderingContext2D, width: number, height: number) {
    this.#context = context
    this.#image = context.createImageData(width, height)
  }

  resize(width: number, height: number): void {
    this.#image = this.#context.createImageData(width, height)
  }

  upload(frame: DisplayShmFrame, stride: number, startByte: number, rect: DisplayRect): void {
    const source = new Uint8Array(frame.pixels)
    const { data, width } = this.#image
    const opaque = frame.format === DisplayPixelFormat.Xrgb8888
    for (let row = 0; row < rect.height; row++) {
      const from = startByte + row * stride
      const to = ((rect.y + row) * width + rect.x) * BYTES_PER_PIXEL
      swizzleRow(source, from, data, to, rect.width, opaque)
    }
  }

  draw(): void {
    this.#context.putImageData(this.#image, 0, 0)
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
  const end = from + width * BYTES_PER_PIXEL
  for (; from < end; from += BYTES_PER_PIXEL, to += BYTES_PER_PIXEL) {
    const alpha = opaque ? OPAQUE : source[from + ALPHA]!
    data[to] = straight(source[from + BGRA_RED_OFFSET]!, alpha)
    data[to + GREEN] = straight(source[from + GREEN]!, alpha)
    data[to + RGBA_BLUE_OFFSET] = straight(source[from]!, alpha)
    data[to + ALPHA] = alpha
  }
}

function straight(channel: number, alpha: number): number {
  if (alpha === OPAQUE) return channel
  if (alpha === 0) return 0
  return Math.min(OPAQUE, Math.round((channel * OPAQUE) / alpha))
}
