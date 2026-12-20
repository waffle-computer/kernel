import type { PixelMemoryAccount } from "./shm-presenter.js"
import { ShmContent, bytes, softwareRaster, save, type Batch } from "./shm-content.js"
import { overlap, sceneDamage, type ImageBox } from "./shm-damage.js"
import type { DisplayRect } from "./protocol.js"
import type { Layer } from "./shm-output.js"

function draw(
  ctx: OffscreenCanvasRenderingContext2D,
  content: ShmContent,
  next: readonly ImageBox[],
  r: DisplayRect,
) {
  ctx.clearRect(r.x, r.y, r.width, r.height)
  for (const layer of next) {
    const area = overlap(r, layer)
    if (!area) continue
    const { x, y, width, height } = area
    ctx.drawImage(
      content.images.get(layer.id)!.ctx.canvas,
      x - layer.x,
      y - layer.y,
      width,
      height,
      x,
      y,
      width,
      height,
    )
  }
}

function patchCost(spans: readonly DisplayRect[], live: boolean) {
  let scratch = 0
  let transient = 0
  for (const rect of spans) {
    const size = bytes(rect)
    scratch = Math.max(scratch, size)
    if (live) transient += size
  }
  return { scratch, transient }
}

function cost(content: ShmContent, updates: Batch, dirty: readonly DisplayRect[]) {
  let permanent = 0
  let scratch = 0
  let transient = 0
  for (const rect of dirty) transient += bytes(rect)
  for (const [id, patch] of updates) {
    const live = content.images.get(id) !== undefined
    if (!live) permanent += bytes(patch.frame)
    const span = patchCost(patch.spans, live)
    scratch = Math.max(scratch, span.scratch)
    transient += span.transient
  }
  return { permanent, work: transient + scratch }
}

function rollback(undo: (() => void)[]) {
  while (undo.length) undo.pop()!()
}

/** One root. Input storage stays independent of membership in the visible layer list. */
export class ShmScene {
  readonly content: ShmContent
  readonly ctx: OffscreenCanvasRenderingContext2D
  readonly bounds: DisplayRect
  readonly size: number
  layout: readonly ImageBox[] = []
  visible = 0
  #decision: ((installed: boolean) => void) | undefined
  constructor(
    readonly root: number,
    readonly imageId: number,
    width: number,
    height: number,
    readonly account: PixelMemoryAccount,
    readonly raster = softwareRaster,
  ) {
    this.content = new ShmContent(account, raster)
    this.bounds = { x: 0, y: 0, width, height }
    this.size = bytes(this.bounds)
    account.reserve(this.size)
    try {
      this.ctx = raster.canvas(width, height)
    } catch (error) {
      account.release(this.size)
      throw error
    }
  }
  retain(ticket: number) {
    const batch = this.content.batches.get(ticket)
    if (!batch) throw new Error("Unknown batch")
    try {
      this.#applyRetained(batch)
    } finally {
      this.content.discard(ticket)
    }
  }
  #applyRetained(batch: Batch) {
    const root = batch.get(this.root)?.frame
    if (root && (root.width !== this.bounds.width || root.height !== this.bounds.height))
      throw new RangeError("Invalid retained root extent")
    if (this.layout.some((l) => batch.has(l.id))) throw new Error("Image has a live placement")
    const { permanent, work } = cost(this.content, batch, [])
    const undo: (() => void)[] = []
    this.account.reserve(permanent + work)
    try {
      this.content.apply(batch, undo)
    } catch (error) {
      this.#rollback(undo, permanent)
      throw error
    } finally {
      this.account.release(work)
    }
  }
  #rollback(undo: (() => void)[], releaseBytes: number) {
    try {
      rollback(undo)
    } finally {
      this.account.release(releaseBytes)
    }
  }
  #makeDecision(
    batch: number | undefined,
    undo: (() => void)[],
    reserve: number,
    work: number,
    next: readonly ImageBox[],
  ) {
    return (installed: boolean) => {
      if (batch !== undefined) this.content.discard(batch)
      if (!installed) {
        this.#rollback(undo, reserve)
        return
      }
      this.account.release(work + this.size + this.visible)
      this.visible = this.size
      this.layout = next
    }
  }
  prepare(layers?: readonly Layer[], batch?: number) {
    if (this.#decision) throw new Error("Publication pending")
    const updates: Batch | undefined =
      batch === undefined ? new Map() : this.content.batches.get(batch)
    if (!updates) throw new Error("Unknown batch")
    const next = layers ? this.content.layout(layers, updates) : this.layout
    const root = next[0]
    if (
      !root ||
      root.id !== this.root ||
      root.x ||
      root.y ||
      root.width !== this.bounds.width ||
      root.height !== this.bounds.height
    )
      throw new RangeError("Output requires its complete root")
    const patches = new Map<number, readonly DisplayRect[]>()
    for (const [id, u] of updates) patches.set(id, u.spans)
    const dirty = layers ? sceneDamage(this.bounds, this.layout, next, patches) : []
    const { permanent, work } = cost(this.content, updates, dirty)
    const reserve = work + permanent + this.size * 2
    this.account.reserve(reserve)
    const undo: (() => void)[] = []
    this.#decision = this.#makeDecision(batch, undo, reserve, work, next)
    this.content.apply(updates, undo)
    for (const r of dirty) {
      undo.push(save(this.ctx, r))
      draw(this.ctx, this.content, next, r)
    }
    return this.raster.snapshot(this.ctx.canvas)
  }
  settle(installed: boolean) {
    const decide = this.#decision
    this.#decision = undefined
    decide?.(installed)
  }
  dispose() {
    this.settle(false)
    for (const id of this.content.batches.keys()) this.content.discard(id)
    for (const id of this.content.images.keys()) this.content.retire(id)
    this.ctx.canvas.width = 0
    this.account.release(this.size + this.visible)
  }
}
