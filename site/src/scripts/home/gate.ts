const reduced = matchMedia("(prefers-reduced-motion: reduce)")
const gates = new Set<Gate>()
let paused = false

/** Each drawing waits for its own viewport, and shares the page's pause switch. */
export class Gate {
  visible = false
  private resume?: () => void
  private stopped = true

  constructor(readonly root: HTMLElement) {
    gates.add(this)
    const observer = new IntersectionObserver((entries) => {
      this.visible = entries.at(-1)?.isIntersecting ?? false
      this.sync()
    })
    observer.observe(root)
  }

  sync(): void {
    const stopped = paused || reduced.matches || document.hidden || !this.visible
    if (this.stopped === stopped) return
    this.stopped = stopped
    this.root.classList.toggle("paused", stopped)
    if (stopped) {
      for (const effect of this.root.getAnimations({ subtree: true })) effect.cancel()
      return
    }
    this.resume?.()
    this.resume = undefined
  }

  /** One sequential loop per drawing. A closed gate schedules no further work. */
  async sleep(ms: number): Promise<void> {
    if (ms) await new Promise((resolve) => window.setTimeout(resolve, ms))
    while (this.stopped)
      await new Promise<void>((resolve) => {
        this.resume = resolve
      })
  }
}

export function bindMotion(button: HTMLButtonElement): void {
  const sync = () => {
    button.hidden = reduced.matches
    button.setAttribute("aria-label", paused ? "Play animations" : "Pause animations")
    button.classList.toggle("playing", !paused)
    for (const gate of gates) gate.sync()
  }
  button.addEventListener("click", () => {
    paused = !paused
    sync()
  })
  document.addEventListener("visibilitychange", sync)
  reduced.addEventListener("change", sync)
  sync()
}
