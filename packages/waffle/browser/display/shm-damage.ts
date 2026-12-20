import type { DisplayRect } from "./protocol.js"
import type { Layer } from "./shm-output.js"

export interface ImageBox extends Layer {
  readonly width: number
  readonly height: number
}
const MAX_PIECES = 32

export function overlap(a: DisplayRect, b: DisplayRect): DisplayRect | undefined {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const width = Math.min(a.x + a.width, b.x + b.width) - x
  const height = Math.min(a.y + a.height, b.y + b.height) - y
  if (width > 0 && height > 0) return { x, y, width, height }
}

function subtract(r: DisplayRect, cut: DisplayRect): DisplayRect[] {
  const shared = overlap(r, cut)
  if (!shared) return [r]
  const { x, y, width, height } = shared
  const right = x + width
  const bottom = y + height
  const left: DisplayRect[] = []
  if (y > r.y) left.push({ x: r.x, y: r.y, width: r.width, height: y - r.y })
  if (bottom < r.y + r.height)
    left.push({ x: r.x, y: bottom, width: r.width, height: r.y + r.height - bottom })
  if (x > r.x) left.push({ x: r.x, y, width: x - r.x, height })
  if (right < r.x + r.width) left.push({ x: right, y, width: r.x + r.width - right, height })
  return left
}

function bounds(all: readonly DisplayRect[]): DisplayRect {
  let x = Infinity,
    y = Infinity,
    right = 0,
    bottom = 0
  for (const r of all) {
    x = Math.min(x, r.x)
    y = Math.min(y, r.y)
    right = Math.max(right, r.x + r.width)
    bottom = Math.max(bottom, r.y + r.height)
  }
  return { x, y, width: right - x, height: bottom - y }
}

function subtractExisting(rect: DisplayRect, existing: readonly DisplayRect[]): DisplayRect[] {
  let pieces = [rect]
  for (const used of existing) {
    pieces = pieces.flatMap((piece) => subtract(piece, used))
    if (!pieces.length) return pieces
  }
  return pieces
}

/** Bound fragmentation over the complete clipped input, including the unprocessed suffix. */
function damageUnion(all: readonly DisplayRect[]): DisplayRect[] {
  const result: DisplayRect[] = []
  for (const r of all) {
    const pieces = subtractExisting(r, result)
    if (result.length + pieces.length > MAX_PIECES) return [bounds(all)]
    for (const piece of pieces) result.push(piece)
  }
  return result
}

function restacked(
  a: ImageBox,
  b: ImageBox,
  order: ReadonlyMap<number, number>,
): DisplayRect | undefined {
  const first = order.get(a.id)
  const second = order.get(b.id)
  if (first !== undefined && second !== undefined && first > second) return overlap(a, b)
}

export function sceneDamage(
  output: DisplayRect,
  prior: readonly ImageBox[],
  next: readonly ImageBox[],
  patches: ReadonlyMap<number, readonly DisplayRect[]>,
): DisplayRect[] {
  const dirty: DisplayRect[] = []
  const add = (area: DisplayRect | undefined) => {
    const clipped = area && overlap(area, output)
    if (clipped) dirty.push(clipped)
  }
  const order = new Map(prior.map((layer, i) => [layer.id, i]))
  const keep = new Set(next.map((l) => l.id))
  for (const layer of prior) if (!keep.has(layer.id)) add(layer)
  for (let i = 0; i < next.length; i++) {
    const layer = next[i]!
    const index = order.get(layer.id)
    const old = index === undefined ? undefined : prior[index]
    if (!old || old.x !== layer.x || old.y !== layer.y) {
      add(old)
      add(layer)
    }
    for (const r of patches.get(layer.id) ?? [])
      add({ x: layer.x + r.x, y: layer.y + r.y, width: r.width, height: r.height })
    for (let j = 0; j < i; j++) add(restacked(next[j]!, layer, order))
  }
  return damageUnion(dirty)
}
