import {
  DisplayPixelFormat,
  DisplayShmError,
  DisplayShmErrorCode,
  DISPLAY_IMAGE_SURFACE_LIMIT,
  type DisplayRect,
  type DisplayShmFrame,
} from "./protocol.js"
import { BYTES_PER_PIXEL, swizzleRow } from "./shm-software-backend.js"
import {
  validateDimensions,
  validateFrameData,
  isCompleteFrame,
  type PixelMemoryAccount,
} from "./shm-presenter.js"
import { checkSpans, type Patch, type Layer } from "./shm-output.js"
import type { ImageBox } from "./shm-damage.js"

export function bytes(r: Pick<DisplayRect, "width" | "height">): number {
  return r.width * r.height * BYTES_PER_PIXEL
}

function canvas(width: number, height: number) {
  const ctx = new OffscreenCanvas(width, height).getContext("2d")
  if (!ctx) throw new Error("Software canvas unavailable")
  return ctx
}

export const softwareRaster = {
  canvas,
  snapshot: (source: OffscreenCanvas) => createImageBitmap(source),
}

interface Stored {
  readonly ctx: OffscreenCanvasRenderingContext2D
  sequence: number
}
interface Span extends DisplayRect {
  readonly byteOffset: number
  readonly stride: number
}
interface Upload extends Patch {
  readonly spans: readonly Span[]
}
export type Batch = ReadonlyMap<number, Upload>

function checkPatch(change: Patch, prior: Stored | undefined): Upload {
  const { frame, sequence } = change
  const { width, height, packedRects, format } = frame
  checkSpans(frame)
  validateDimensions(width, height)
  if (format !== DisplayPixelFormat.Xrgb8888 || !(frame.pixels instanceof ArrayBuffer))
    throw new RangeError("Expected opaque software pixels")
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence <= (prior?.sequence ?? 0))
    throw new RangeError("Stale image sequence")
  if (prior && (prior.ctx.canvas.width !== width || prior.ctx.canvas.height !== height))
    throw new RangeError("Image extent changed")
  if (packedRects && frame.damage) throw new RangeError("Ambiguous patch list")
  validateFrameData(frame)
  if ((!prior || sequence !== prior.sequence + 1) && !isCompleteFrame(frame))
    throw new DisplayShmError(DisplayShmErrorCode.fullRefreshRequired, "Missing initial pixels")
  const stride = frame.stride ?? width * BYTES_PER_PIXEL
  const ranges = frame.damage ?? [{ x: 0, y: 0, width, height }]
  const spans =
    packedRects ??
    ranges.map((r) => ({ ...r, stride, byteOffset: r.y * stride + r.x * BYTES_PER_PIXEL }))
  for (const r of spans) {
    if (
      r.width <= 0 ||
      r.height <= 0 ||
      r.x < 0 ||
      r.y < 0 ||
      r.x + r.width > width ||
      r.y + r.height > height
    )
      throw new RangeError("Damage outside image")
  }
  return { ...change, spans }
}

function applySpan(ctx: OffscreenCanvasRenderingContext2D, frame: DisplayShmFrame, r: Span) {
  const input = new Uint8Array(frame.pixels)
  const patch = ctx.createImageData(r.width, r.height)
  for (let row = 0; row < r.height; row++) {
    swizzleRow(
      input,
      r.byteOffset + row * r.stride,
      patch.data,
      row * r.width * BYTES_PER_PIXEL,
      r.width,
      true,
    )
  }
  ctx.putImageData(patch, r.x, r.y)
}

export function save(ctx: OffscreenCanvasRenderingContext2D, r: DisplayRect) {
  const data = ctx.getImageData(r.x, r.y, r.width, r.height)
  return () => ctx.putImageData(data, r.x, r.y)
}

export class ShmContent {
  readonly images = new Map<number, Stored | undefined>()
  readonly batches = new Map<number, Batch>()
  constructor(
    readonly account: PixelMemoryAccount,
    readonly raster: typeof softwareRaster,
  ) {}
  stage(ticket: number, updates: readonly Patch[], credit: number) {
    if (!updates.length || updates.length > this.images.size || this.batches.has(ticket))
      throw new RangeError("Invalid staged images")
    const changes = new Map<number, Upload>()
    let total = 0
    for (const update of updates) {
      const { id } = update
      if (!this.images.has(id) || changes.has(id) || this.pending(id))
        throw new RangeError("Invalid or busy image")
      changes.set(id, checkPatch(update, this.images.get(id)))
      total += update.frame.pixels.byteLength
    }
    if (total !== credit) throw new RangeError("Input reservation changed")
    this.batches.set(ticket, changes)
  }
  pending(id: number) {
    for (const batch of this.batches.values()) if (batch.has(id)) return true
    return false
  }
  discard(ticket: number) {
    const batch = this.batches.get(ticket)
    if (!batch) throw new Error("Unknown staged group")
    this.batches.delete(ticket)
    for (const item of batch.values()) this.account.release(item.frame.pixels.byteLength)
  }
  retire(id: number) {
    const prior = this.images.get(id)
    if (prior) {
      this.account.release(bytes(prior.ctx.canvas))
      prior.ctx.canvas.width = 0
    }
    this.images.delete(id)
  }
  layout(layers: readonly Layer[], updates: Batch): ImageBox[] {
    if (layers.length > DISPLAY_IMAGE_SURFACE_LIMIT) throw new RangeError("Too many layers")
    const seen = new Set<number>()
    return layers.map(({ id, x, y }) => {
      const size = updates.get(id)?.frame ?? this.images.get(id)?.ctx.canvas
      if (
        !size ||
        seen.has(id) ||
        !Number.isSafeInteger(x) ||
        !Number.isSafeInteger(y) ||
        !Number.isSafeInteger(x + size.width) ||
        !Number.isSafeInteger(y + size.height)
      )
        throw new RangeError("Invalid placement")
      seen.add(id)
      return { id, x, y, width: size.width, height: size.height }
    })
  }
  apply(batch: Batch, undo: (() => void)[]) {
    for (const [id, upload] of batch) this.#applyImage(id, upload, undo)
  }
  #applyImage(id: number, { frame, sequence, spans }: Upload, undo: (() => void)[]) {
    const old = this.images.get(id)
    const image = old ?? { ctx: this.raster.canvas(frame.width, frame.height), sequence }
    const before = image.sequence
    undo.push(() => {
      image.sequence = before
      if (!old) image.ctx.canvas.width = 0
      this.images.set(id, old)
    })
    this.images.set(id, image)
    image.sequence = sequence
    for (const r of spans) {
      if (old) undo.push(save(image.ctx, r))
      applySpan(image.ctx, frame, r)
    }
  }
}
