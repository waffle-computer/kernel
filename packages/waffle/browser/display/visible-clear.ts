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
    if (performance.timeOrigin + performance.now() >= deadline) return false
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

/** A worker rendering callback can precede the page's placeholder update.
 * Only wait while the page is visible, within the original clear deadline. */
export function observeClear(elements: HTMLCanvasElement[], deadline: number, finish: () => void) {
  const remaining = deadline - performance.timeOrigin - performance.now()
  if (remaining <= 0 || globalThis.document?.visibilityState !== "visible" || !elements.length) {
    finish()
    return
  }
  const ctx = scratch()
  if (!ctx) {
    finish()
    return
  }
  let frame: number | undefined
  const stop = () => {
    clearTimeout(timer)
    if (frame !== undefined) cancelAnimationFrame(frame)
    document.removeEventListener("visibilitychange", stop)
    ctx.canvas.width = 0
    finish()
  }
  const check = () => {
    while (elements.length) {
      const el = elements.at(-1)!
      try {
        if (!cleared(ctx, el, deadline)) {
          frame = requestAnimationFrame(check)
          return
        }
      } catch {
        // Unreadable content cannot supply a receipt. Reset any tainted backing.
        ctx.canvas.width = TILE
        ctx.globalCompositeOperation = "copy"
      }
      elements.pop()
    }
    stop()
  }
  const timer = setTimeout(stop, remaining)
  document.addEventListener("visibilitychange", stop)
  check()
  return stop
}
