import { FLIGHT_MS, fly, setTicks, tap } from "./board"
import { Gate } from "./gate"
import { plates, wirePoints } from "./iso"

async function processes(gate: Gate): Promise<void> {
  const targets = gate.root.querySelectorAll(".cube, .tag")
  const label = gate.root.querySelector("text")!
  await gate.sleep(0)
  for (let pid = 8; ; pid = (pid % 99) + 1) {
    await gate.sleep(1900)
    for (const target of targets) target.classList.add("done")
    label.textContent = "exit 0"
    await gate.sleep(700)
    for (const target of targets) target.classList.remove("done", "on")
    await gate.sleep(800)
    label.textContent = `pid ${pid}`
    for (const target of targets) target.classList.add("on")
  }
}

async function filesystem(gate: Gate): Promise<void> {
  const [writer, reader] = gate.root.querySelectorAll(".cube")
  const marks = gate.root.querySelectorAll(".tick")
  await gate.sleep(0)
  for (;;) {
    await gate.sleep(900)
    setTicks(gate.root, 0)
    for (let n = 1; n <= 4; n++) {
      await gate.sleep(560)
      tap(writer!)
      setTicks(gate.root, n)
    }
    for (let n = 0; n < 4; n++) {
      await gate.sleep(560)
      tap(reader!)
      marks[n]!.classList.add("read")
    }
  }
}

async function pipes(gate: Gate): Promise<void> {
  const slots = gate.root.querySelectorAll(".slot")
  const writer = gate.root.querySelector(".cube")!
  await gate.sleep(0)
  for (;;) {
    await gate.sleep(600)
    for (const slot of slots) {
      slot.classList.add("full")
      await gate.sleep(300)
    }
    writer.classList.add("wait")
    await gate.sleep(1000)
    writer.classList.remove("wait")
    for (const slot of slots) {
      slot.classList.remove("full")
      await gate.sleep(320)
    }
  }
}

async function preview(gate: Gate): Promise<void> {
  const out = wirePoints(plates.D)
  const back = out.toReversed()
  const [server, client] = gate.root.querySelectorAll(".cube")
  await gate.sleep(0)
  for (;;) {
    await gate.sleep(1100)
    fly(plates.D, back)
    await gate.sleep(FLIGHT_MS)
    tap(server!)
    await gate.sleep(280)
    fly(plates.D, out)
    await gate.sleep(FLIGHT_MS)
    tap(client!)
  }
}

export function startDetails(): void {
  const loops = { A: processes, B: filesystem, C: pipes, D: preview }
  for (const [id, loop] of Object.entries(loops)) {
    void loop(new Gate(document.getElementById(`detail-${id}`)!))
  }
}
