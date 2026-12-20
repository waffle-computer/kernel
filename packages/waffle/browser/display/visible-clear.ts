const TILE = 128
const ALPHA = 3
const CHANNELS = 4

function transparent(
  ctx: CanvasRenderingContext2D,
  element: HTMLCanvasElement,
  x: number,
  y: number,
) {
  const w = Math.min(TILE, element.width - x)
  const h = Math.min(TILE, element.height - y)
  ctx.drawImage(element, x, y, w, h, 0, 0, w, h)
  const pixels = ctx.getImageData(0, 0, w, h).data
  for (let i = ALPHA; i < pixels.length; i += CHANNELS) if (pixels[i]) return false
  return true
}

function rowTransparent(
  ctx: CanvasRenderingContext2D,
  element: HTMLCanvasElement,
  y: number,
  deadline: number,
  isStopped: () => boolean,
) {
  for (let x = 0; x < element.width; x += TILE) {
    if (isStopped() || expired(deadline)) return false
    if (!transparent(ctx, element, x, y)) return false
  }
  return true
}

function cleared(
  ctx: CanvasRenderingContext2D,
  element: HTMLCanvasElement,
  deadline: number,
  isStopped: () => boolean,
) {
  for (let y = 0; y < element.height; y += TILE) {
    if (isStopped() || expired(deadline)) return false
    if (!rowTransparent(ctx, element, y, deadline, isStopped)) return false
  }
  return true
}

function scratch() {
  try {
    const probe = document.createElement("canvas")
    probe.width = probe.height = TILE
    const ctx = probe.getContext("2d", { willReadFrequently: true })
    if (!ctx) {
      probe.width = 0
      return null
    }
    ctx.globalCompositeOperation = "copy"
    return ctx
  } catch {
    return null
  }
}

function ready(
  ctx: CanvasRenderingContext2D,
  element: HTMLCanvasElement,
  deadline: number,
  isStopped: () => boolean,
) {
  try {
    return cleared(ctx, element, deadline, isStopped)
  } catch {
    if (isStopped()) return false
    // Reset a tainted backing so a failed read cannot suppress the other placeholders.
    ctx.canvas.width = TILE
    ctx.globalCompositeOperation = "copy"
    return true
  }
}

interface ObservableDocument {
  readonly defaultView?: { readonly closed?: boolean } | null
  readonly hidden?: boolean
  readonly visibilityState?: DocumentVisibilityState
}

interface ObservableCanvas {
  readonly isConnected?: boolean
  readonly ownerDocument?: ObservableDocument | null
}

/** Whether a transferred placeholder can still present frames that the host can observe. */
export function isObservablePlaceholder(element: HTMLCanvasElement): boolean {
  const target: ObservableCanvas = element
  try {
    if (target.isConnected === false) return false
    const doc = target.ownerDocument
    if (!doc) return true
    const view = doc.defaultView
    if (doc === globalThis.document) {
      return view !== null && view?.closed !== true
    }
    if (!view || view.closed) return false
    if (doc.hidden || doc.visibilityState === "hidden") return false
    return true
  } catch {
    return false
  }
}

function drainCleared(
  ctx: CanvasRenderingContext2D,
  elements: HTMLCanvasElement[],
  deadline: number,
  isStopped: () => boolean,
) {
  while (!isStopped() && elements.length) {
    const element = elements.at(-1)!
    if (!isObservablePlaceholder(element)) {
      elements.pop()
      continue
    }
    const clear = ready(ctx, element, deadline, isStopped)
    if (isStopped() || expired(deadline)) return false
    if (!clear) return true
    elements.pop()
  }
  return false
}

function canObserve(elements: readonly HTMLCanvasElement[], deadline: number, signal: AbortSignal) {
  return (
    elements.some(isObservablePlaceholder) &&
    !signal.aborted &&
    globalThis.document?.visibilityState === "visible" &&
    typeof globalThis.requestAnimationFrame === "function" &&
    !expired(deadline)
  )
}

/** A worker rendering callback can precede the page's placeholder update.
 * Only wait while the page is visible, within the original clear deadline. */
export function observeClear(
  elements: HTMLCanvasElement[],
  deadline: number,
  signal: AbortSignal,
  finish: () => void,
) {
  if (!canObserve(elements, deadline, signal)) return finish()
  const ctx = scratch()
  if (!ctx) return finish()
  if (signal.aborted || document.visibilityState !== "visible" || expired(deadline)) {
    ctx.canvas.width = 0
    return finish()
  }
  let frame: number | undefined
  let stopped = false
  const isStopped = () => stopped
  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    signal.removeEventListener("abort", stop)
    document.removeEventListener("visibilitychange", stop)
    ctx.canvas.width = 0
    finish()
  }
  const check = () => {
    frame = undefined
    if (!drainCleared(ctx, elements, deadline, isStopped)) return stop()
    frame = requestAnimationFrame(check)
  }
  const timer = setTimeout(stop, Math.max(0, deadline - performance.timeOrigin - performance.now()))
  document.addEventListener("visibilitychange", stop)
  signal.addEventListener("abort", stop, { once: true })
  check()
}

function expired(deadline: number) {
  return performance.timeOrigin + performance.now() >= deadline
}
