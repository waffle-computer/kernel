import { stopEffects } from "./board"

const reduced = matchMedia("(prefers-reduced-motion: reduce)")
const gates = new Set<Gate>()
let paused = false

class Gate {
  visible = false
  timer?: number
  constructor(
    readonly root: HTMLElement,
    readonly advance: () => void,
  ) {}

  sync(): void {
    const stopped = paused || reduced.matches || document.hidden || !this.visible
    this.root.classList.toggle("paused", stopped)
    if (stopped && this.timer === undefined) return
    if (stopped) {
      window.clearInterval(this.timer)
      this.timer = undefined
      stopEffects(this.root)
      return
    }
    this.timer ??= window.setInterval(this.advance, 3200)
  }
}

export function gateOnView(root: HTMLElement, threshold: number, advance: () => void): void {
  const gate = new Gate(root, advance)
  gates.add(gate)
  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries.at(-1)
      if (!entry) return
      gate.visible = entry.isIntersecting && entry.intersectionRatio >= threshold
      gate.sync()
    },
    { threshold },
  )
  observer.observe(root)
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
