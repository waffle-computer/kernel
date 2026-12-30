/** Programs that fault, overflow, grow and never stop, and what their neighbours notice. After `lab/home/abuse.ts`. */
import { HostSignals } from "../../packages/waffle/tests/kernel/host-signals.ts"
import { FAULTS } from "../home/abuse.ts"
import { ENV, type ExitStatus, run, type Runner, sh, type Terminal } from "./driver.ts"
import { P, ProcState, Signal } from "../../packages/waffle/kernel/tables/layout.ts"

const TIMER_MS = 10
const CTRL_C = new Uint8Array([3])
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export interface Interrupted {
  readonly exit: ExitStatus
  readonly out: string
  readonly ms: number
}
/** Type at a terminal whose foreground program does not end by itself. */
export async function interrupt(runner: Runner, argv: readonly string[], restMs = 30, typed: Uint8Array = CTRL_C): Promise<Interrupted> {
  let at = 0
  let out = ""
  const type = async (terminal: Terminal): Promise<void> => {
    await sleep(restMs)
    at = performance.now()
    terminal.type(typed)
  }
  const exit = await run(runner, {
    argv, env: ENV, cwd: "/work",
    stdout: (bytes) => void (out = (out + new TextDecoder().decode(bytes)).slice(-200)),
    stderr: () => {},
    terminal: { rows: 24, columns: 80, onReady: (terminal) => void type(terminal) },
  })
  return { exit, out, ms: performance.now() - at }
}

export async function abuse(runner: Runner) {
  const faults: { script: string; right: boolean; out: string; err: string; ms: number }[] = []
  for (const [script, want] of FAULTS) {
    const { out, err, ms } = await sh(runner, script)
    faults.push({ script, right: out === want, out, err: err.slice(0, 200), ms })
  }
  const interrupts: Record<string, Interrupted> = {}
  const loops: Record<string, readonly string[]> = {
    "a loop without calls": ["/usr/bin/guest", "spin"],
    "a loop of calls": ["/usr/bin/guest", "calls"],
    "a shell loop": ["/usr/bin/dash", "-c", "while :; do :; done"],
    "a shell loop of commands": ["/usr/bin/dash", "-c", "while :; do clear >/dev/null; done"],
    "a program that waits": ["/usr/bin/cat"],
  }
  for (const [name, argv] of Object.entries(loops)) interrupts[name] = await interrupt(runner, argv)
  return { faults, interrupts }
}

/** Run short programs beside one that never stops. */
export async function neighbour(runner: Runner, guest: string, runs: number) {
  const { kernel } = runner.calls
  let slot = -1
  const lives = (at: number): boolean => kernel.proc(at, P.State) === ProcState.Running
  const known = new Set<number>()
  for (let at = 0; at < kernel.procHigh; at++) if (lives(at)) known.add(kernel.proc(at, P.Pid))
  const loud = guest === "none" ? undefined : run(runner, { argv: ["/usr/bin/guest", guest], env: ENV, cwd: "/work", stdout: () => {}, stderr: () => {} })
  await sleep(50)
  for (let at = 0; at < kernel.procHigh && loud; at++) if (lives(at) && !known.has(kernel.proc(at, P.Pid)) && kernel.proc(at, P.Parent) >= 0) slot = at
  if (loud && slot < 0) throw new Error(`${guest} did not start`)
  let timerLateMs = 0
  for (let i = 0; i < 10; i++) {
    const asked = performance.now()
    await sleep(TIMER_MS)
    timerLateMs = Math.max(timerLateMs, performance.now() - asked - TIMER_MS)
  }
  const runsMs: number[] = []
  for (let i = 0; i < runs; i++) {
    const { ms, out } = await sh(runner, "clear >/dev/null; echo $?")
    if (out !== "0\n") throw new Error(`neighbour printed ${out}`)
    runsMs.push(ms)
  }
  if (loud) {
    new HostSignals(kernel).kill(kernel.proc(slot, P.Pid), Signal.KILL)
    await loud
  }
  return { guest, runsMs, timerLateMs }
}

export async function grow(runner: Runner, mib: number) {
  const { out, err, status, ms } = await sh(runner, `guest grow ${mib}`)
  return { mib, out: out + err.slice(0, 200), status, ms }
}
