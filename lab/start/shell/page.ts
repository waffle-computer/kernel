/**
 * Waffle OS's terminal and login shell on this prototype, and nothing else of Waffle OS: no windows, no `init`, no
 * programs from the internet. Everything starts in the first turn: both Workers, the shell's code and the terminal.
 */
import { terminalsOf } from "../../terminals/install.ts"
import { Terminal } from "ghostty-webgpu"
import { GhosttyRuntime } from "ghostty-webgpu/core"
import { Kernel } from "../../combined/kernel/kernel.ts"
import { PAGE_OWNER } from "../../combined/kernel/layout.ts"
import { Screens } from "../../terminals/screen.ts"
import type { SessionPlan } from "../../terminals/session.ts"
import { TerminalStyles } from "waffle-os-appearance"
import { marks } from "../marks.ts"
import { Runtime } from "../runtime.ts"
import etc from "./etc.json"
import type { Opened } from "./worker.ts"
// Made by the script that builds this page.
import packed from "packed-programs"

const SIZE = { columns: 80, rows: 24 }
const query = new URLSearchParams(location.search)
const step = (name: string): void => void performance.mark(`wos:${name}`)

step("script")
const runtime = new Runtime({ programs: packed, base: "/assets/", shell: "bash", volume: query.get("fs") === "memory" ? undefined : "waffle-os", workers: 2 })
const plan: SessionPlan = { argv: ["/usr/bin/bash", "--login"], env: etc.env, cwd: "/home/user", ...SIZE }
const opening = runtime.call<Opened>("open", plan)
runtime.kernel = new Kernel(runtime.memory, runtime.at, PAGE_OWNER)
// The page's own thread may not sleep.
runtime.kernel.mutex.mayPark = false
const screens = new Screens(terminalsOf(runtime.kernel))
step("runtime-made")

async function openTerminal(): Promise<Terminal> {
  const { font, theme } = new TerminalStyles().snapshot()
  const terminal = await Terminal.create({ appearance: { font, theme, backgroundOpacity: 0 }, runtime: { kind: "borrowed", runtime: GhosttyRuntime.create() } })
  await terminal.open(document.querySelector<HTMLElement>("#terminal")!)
  step("terminal-open")
  return terminal
}
async function start(): Promise<void> {
  const drawing = openTerminal()
  const { terminal: number } = await opening
  step("shell-runs")
  /** What came before the terminal could draw. */
  let early: Uint8Array[] | undefined = []
  let terminal: Terminal | undefined
  const screen = screens.attach(number, (bytes) => {
    if (early?.length === 0) step("first-output")
    if (early) early.push(bytes)
    else terminal!.write(bytes)
  })
  terminal = await drawing
  const { columns, rows } = terminal.geometry()
  if (columns !== SIZE.columns || rows !== SIZE.rows) screen.resize(rows, columns)
  for (const bytes of early) terminal.write(bytes)
  early = undefined
  terminal.onData(({ bytes }) => screen.type(bytes))
  terminal.onResize((size) => screen.resize(size.rows, size.cols))
  terminal.focus()
  Object.assign(globalThis, { visibleLines: () => terminal.visibleLines(), steps: () => marks })
}
void start()
