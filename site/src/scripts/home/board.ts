import { fix, type Point, type Sheet } from "./iso"

export const FLIGHT_MS = 420

export function setTicks(root: Element, count: number): void {
  for (const [index, mark] of root.querySelectorAll(".tick").entries()) {
    mark.classList.toggle("on", index < count)
    mark.classList.remove("read")
  }
}

export function tap(block: Element): void {
  block
    .querySelector(".body")!
    .animate(
      [
        { transform: "translateY(0)" },
        { transform: "translateY(5px)" },
        { transform: "translateY(0)" },
      ],
      { duration: 250, easing: "ease-in-out" },
    )
}

/** Run a comet along the ridges. Pausing cancels and removes both paths. */
export function fly(sheet: Sheet, points: readonly Point[]): void {
  const layer = document.getElementById(`${sheet.key}fx`)!
  const trace = document.createElementNS("http://www.w3.org/2000/svg", "path")
  trace.setAttribute("d", `M${points.map(([x, y]) => `${fix(x)},${fix(y)}`).join(" L")}`)
  trace.setAttribute("class", "trace")
  const comet = trace.cloneNode() as SVGPathElement
  comet.setAttribute("class", "comet")
  layer.append(trace, comet)
  const length = comet.getTotalLength()
  const head = Math.min(44, length * 0.45)
  comet.style.strokeDasharray = `${head} ${length + head}`
  const fade = trace.animate([{ opacity: 0.6 }, { opacity: 0 }], { duration: 800, easing: "ease" })
  const run = comet.animate([{ strokeDashoffset: head }, { strokeDashoffset: -length }], {
    duration: FLIGHT_MS,
    easing: "cubic-bezier(0.77, 0, 0.175, 1)",
  })
  run.onfinish = run.oncancel = () => comet.remove()
  fade.onfinish = fade.oncancel = () => trace.remove()
}
