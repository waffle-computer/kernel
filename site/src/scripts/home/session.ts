import { pulse } from "./board"
import { bindMotion, gateOnView } from "./gate"

export function startSession(): void {
  const stage = document.querySelector<HTMLElement>("#stage")!
  const plate = stage.querySelector<SVGSVGElement>("#plate svg")!
  const narrow = matchMedia("(max-width: 959px)")
  const resize = () => {
    plate.setAttribute("viewBox", narrow.matches ? "14 -8 606 512" : "0 0 634 504")
  }
  resize()
  narrow.addEventListener("change", resize)

  const commands = stage.querySelectorAll<HTMLElement>("#tty [data-frame]")
  const targets = stage.querySelectorAll("[data-frame]")
  let current = 0
  gateOnView(stage, 0.1, () => {
    current = (current + 1) % commands.length
    for (const target of targets)
      target.classList.toggle("on", target.getAttribute("data-frame") === String(current))
    stage.querySelector("#count")!.textContent = String(stage.querySelectorAll(".cube.on").length)
    stage.querySelector("#pipes")!.textContent = String(stage.querySelectorAll(".pipe.on").length)
    pulse(stage, ".cube.on:not(.shell) .body")
  })

  const details = document.querySelector<HTMLElement>("#details")!
  gateOnView(details, 0.15, () => pulse(details, ".signal"))
  bindMotion(document.querySelector<HTMLButtonElement>("#pause")!)
}
