import { frames, opening, shell, ROWS, PROMPT } from "../../data/trace"
import { FLIGHT_MS, fly, setTicks, tap } from "./board"
import { bindMotion, Gate } from "./gate"
import { hero, route, type Point } from "./iso"
import { startDetails } from "./details"

function gauge(id: string, value: number): void {
  const target = document.getElementById(id)!
  const text = String(value)
  if (target.textContent === text) return
  target.textContent = text
  target.animate([{ color: "#fff" }, { color: "#ffc53d" }], { duration: 360 })
}

function line(tty: HTMLElement, text: string, output = false): HTMLElement {
  const row = document.createElement("div")
  if (!output) {
    const prompt = document.createElement("span")
    prompt.textContent = PROMPT
    row.append(prompt)
  }
  row.classList.toggle("output", output)
  const content = document.createElement("b")
  content.textContent = text
  row.append(content)
  tty.append(row)
  while (tty.childElementCount > ROWS) tty.firstElementChild!.remove()
  return content
}

async function type(gate: Gate, tty: HTMLElement, command: string): Promise<void> {
  const input = line(tty, "")
  await gate.sleep(440)
  for (const character of command) {
    input.append(character)
    await gate.sleep(character === " " ? 74 : 38)
  }
  await gate.sleep(240)
  tap(gate.root.querySelector(".cube.shell")!)
}

async function emitOutput(
  gate: Gate,
  tty: HTMLElement,
  response: readonly Point[],
  output: string,
): Promise<void> {
  if (!output) return
  fly(hero, response)
  await gate.sleep(FLIGHT_MS)
  for (const text of output.split("\n")) line(tty, text, true)
}

async function play(gate: Gate): Promise<void> {
  const tty = document.getElementById("tty")!
  let spawned = opening.blocks.length + 1
  const steps = frames.map((frame, index) => {
    const routes = frame.blocks.map(({ cell }) => route(hero, shell.cell, cell))
    return {
      frame,
      routes,
      response: routes.at(-1)!.toReversed(),
      targets: gate.root.querySelectorAll(`[data-frame="${index}"]`),
    }
  })
  // Astro already drew the first pipeline. Complete it before typing the next command.
  let index = 0
  await gate.sleep(0)
  for (;;) {
    const { frame, response, targets } = steps[index]!
    await gate.sleep(frame.blocks.length > 1 ? 1800 : 1050)
    setTicks(gate.root, frame.files)
    gauge("files", frame.files)
    await emitOutput(gate, tty, response, frame.output)
    for (const target of targets) target.classList.add("done")
    await gate.sleep(480)
    for (const target of targets) target.classList.remove("on", "done")
    gauge("count", 1)
    gauge("pipes", 0)

    index = (index + 1) % steps.length
    const next = steps[index]!
    await type(gate, tty, next.frame.command)
    for (const path of next.routes) fly(hero, path)
    await gate.sleep(FLIGHT_MS)
    for (const target of next.targets) target.classList.add("on")
    spawned += next.frame.blocks.length
    gauge("spawned", spawned)
    gauge("count", next.frame.blocks.length + 1)
    gauge("pipes", next.frame.blocks.filter((block) => block.pipe).length)
  }
}

export function startSession(): void {
  const stage = document.getElementById("stage")!
  const plate = stage.querySelector<SVGSVGElement>("#plate svg")!
  const narrow = matchMedia("(max-width: 959px)")
  const resize = () => {
    plate.setAttribute("viewBox", narrow.matches ? "14 -8 606 512" : "0 0 634 504")
  }
  resize()
  narrow.addEventListener("change", resize)
  void play(new Gate(stage))
  startDetails()
  bindMotion(document.querySelector<HTMLButtonElement>("#pause")!)
}
