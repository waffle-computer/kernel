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

function cleared(ctx: CanvasRenderingContext2D, element: HTMLCanvasElement, deadline: number) {
  for (let y = 0; y < element.height; y += TILE) {
    if (expired(deadline)) return false
    for (let x = 0; x < element.width; x += TILE) if (!transparent(ctx, element, x, y)) return false
  }
  return true
}

function scratch() {
  try {
    const probe = document.createElement("canvas")
    probe.width = probe.height = TILE
    const ctx = probe.getContext("2d", { willReadFrequently: true })
    if (ctx) ctx.globalCompositeOperation = "copy"
    return ctx
  } catch {
    return null
  }
}

function ready(ctx: CanvasRenderingContext2D, element: HTMLCanvasElement, deadline: number) {
  try {
    return cleared(ctx, element, deadline)
  } catch {
    // Reset a tainted backing so a failed read cannot suppress the other placeholders.
    ctx.canvas.width = TILE
    ctx.globalCompositeOperation = "copy"
    return true
  }
}

/** A worker rendering callback can precede the page's placeholder update.
 * Only wait while the page is visible, within the original clear deadline. */
export function observeClear(
  elements: HTMLCanvasElement[],
  deadline: number,
  signal: AbortSignal,
  finish: () => void,
) {
  if (!elements.length || globalThis.document?.visibilityState !== "visible" || expired(deadline))
    return finish()
  const ctx = scratch()
  if (!ctx || signal.aborted || document.visibilityState !== "visible") return finish()
  let frame: number | undefined
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    if (frame !== undefined) cancelAnimationFrame(frame)
    signal.removeEventListener("abort", stop)
    document.removeEventListener("visibilitychange", stop)
    ctx.canvas.width = 0
    finish()
  }
  const check = () => {
    while (!stopped && elements.length) {
      const clear = ready(ctx, elements.at(-1)!, deadline)
      if (stopped || expired(deadline)) return stop()
      if (!clear) break
      elements.pop()
    }
    if (stopped || !elements.length) return stop()
    frame = requestAnimationFrame(check)
  }
  const timer = setTimeout(stop, deadline - performance.timeOrigin - performance.now())
  document.addEventListener("visibilitychange", stop)
  signal.addEventListener("abort", stop, { once: true })
  check()
}
function expired(deadline: number) {
  return performance.timeOrigin + performance.now() >= deadline
}
