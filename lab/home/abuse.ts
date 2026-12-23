/** Programs that fault, overflow, grow and never stop, and what their neighbours notice. */
import { Signal } from "../../packages/waffle/kernel/core-ts/abi/wire.ts"
import type { Kernel } from "./kernel.ts"
import { ENV } from "./load.ts"
import { Life, Tty } from "./proc.ts"
import { sh } from "./shell.ts"

const NEIGHBOUR_RUNS = 100
const TIMER_MS = 10
const CTRL_C = new Uint8Array([3])
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Each script and what it must print. */
export const FAULTS: readonly (readonly [script: string, out: string])[] = [
  ["guest fault; echo $?; clear >/dev/null; echo $?", "1\n0\n"],
  ["guest wild; echo $?; clear >/dev/null; echo $?", "1\n0\n"],
  ["guest deep 1000; guest deep 100000000; echo $?; clear >/dev/null; echo $?", "0\n139\n0\n"],
  // Big frames. An engine with little stack of its own ends the program with 139, the others with 1.
  ["guest framed 500 >/dev/null; echo $?; guest framed 100000; [ $? -ne 0 ]; echo $?; clear >/dev/null; echo $?", "0\n0\n0\n"],
  ["guest spin & p=$!; clear >/dev/null; kill -9 $p; wait $p; echo $?", "137\n"],
  ["guest spin & p=$!; clear >/dev/null; kill $p; wait $p; echo $?", "143\n"],
  ["guest calls & p=$!; clear >/dev/null; kill -9 $p; wait $p; echo $?", "137\n"],
  ["guest spawn 20 /usr/bin/clear; echo $?", "20\n0\n"],
]

export interface Growth {
  readonly mib: number
  readonly out: string
  readonly status: number
  readonly ms: number
}
export interface Neighbour {
  readonly guest: string
  readonly runsMs: readonly number[]
  readonly longestMs: number
  /** The longest time that a message from the page would have waited. */
  readonly turnMs: number
  /** The latest that a timer of 10 ms fired. */
  readonly timerLateMs: number
}

async function launch(kernel: Kernel, argv: readonly string[], tty: Tty): Promise<number> {
  return (await kernel.begin({ argv, env: ENV, cwd: "/work", stdin: tty, stdout: tty, stderr: tty })).pid
}

/** Run short programs beside one that never stops. */
export async function neighbour(kernel: Kernel, guest: string): Promise<Neighbour> {
  const tty = new Tty(() => {})
  const pid = guest === "none" ? undefined : await launch(kernel, ["/usr/bin/guest", guest], tty)
  const runsMs: number[] = []
  let turnMs = 0
  let timerLateMs = 0
  for (let i = 0; i < 10; i++) {
    const asked = performance.now()
    await sleep(TIMER_MS)
    timerLateMs = Math.max(timerLateMs, performance.now() - asked - TIMER_MS)
  }
  for (let i = 0; i < NEIGHBOUR_RUNS; i++) {
    const asked = performance.now()
    await new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel()
      port1.onmessage = () => {
        port1.close()
        resolve(undefined)
      }
      port2.postMessage(0)
    })
    turnMs = Math.max(turnMs, performance.now() - asked)
    const { ms, out } = await sh(kernel, "clear >/dev/null; echo $?")
    if (out !== "0\n") throw new Error(`neighbour printed ${out}`)
    runsMs.push(ms)
  }
  if (pid !== undefined) kernel.killFromHost(pid, Signal.KILL)
  await sleep(20)
  if (kernel.processCount !== 0) throw new Error(`not dead: ${kernel.describe()}`)
  return { guest, runsMs, longestMs: Math.max(...runsMs), turnMs, timerLateMs }
}

/** Type Ctrl-C at a terminal whose foreground program loops forever. */
export async function interrupt(kernel: Kernel, argv: readonly string[]): Promise<{ status: string; ms: number }> {
  const tty = new Tty(() => {})
  const p = await kernel.begin({ argv, env: ENV, cwd: "/work", stdin: tty, stdout: tty, stderr: tty })
  await sleep(30)
  const typed = performance.now()
  const ended = new Promise((resolve) => (p.onExit = resolve))
  kernel.type(tty, CTRL_C)
  await ended
  const ms = performance.now() - typed
  await sleep(10)
  return { status: `${Life[p.life]} signal ${p.exit.signal}`, ms }
}

export async function abuse(kernel: Kernel): Promise<Record<string, unknown>> {
  const faults: unknown[] = []
  for (const [script, want] of FAULTS) {
    const { out, err, ms } = await sh(kernel, script)
    faults.push({ script, right: out === want, out, err, ms })
  }
  const interrupts = {
    "guest spin": await interrupt(kernel, ["/usr/bin/guest", "spin"]),
    "guest calls": await interrupt(kernel, ["/usr/bin/guest", "calls"]),
    "dash loop": await interrupt(kernel, ["/usr/bin/dash", "-c", "while :; do :; done"]),
    "dash loop of commands": await interrupt(kernel, ["/usr/bin/dash", "-c", "while :; do clear >/dev/null; done"]),
  }
  const neighbours: Neighbour[] = []
  for (const guest of ["none", "spin", "calls", "stats", "reads"]) neighbours.push(await neighbour(kernel, guest))
  return { faults, interrupts, neighbours, left: kernel.processCount }
}

export async function grow(kernel: Kernel, mib: number): Promise<Growth> {
  const { out, err, status, ms } = await sh(kernel, `guest grow ${mib}`)
  return { mib, out: out + err, status, ms }
}

export interface Crowd {
  /** How many programs were alive when the next one could not start, or `asked`. */
  readonly alive: number
  readonly asked: number
  readonly startMs: number
  /** What a shell still does beside them, and after they are gone. */
  readonly beside: string
  readonly after: string
  readonly left: number
}
/** Start programs that wait for input until one cannot start, then end them all. */
export async function crowd(kernel: Kernel, asked: number): Promise<Crowd> {
  const probe = async (): Promise<string> => {
    try {
      const { out, err, status } = await sh(kernel, "echo hello | cat | wc -c")
      return `${out}${err}`.trim() || `status ${status}`
    } catch (error) {
      return String(error)
    }
  }
  // The first run loads the shell, and preparing its fork takes a memory too.
  await probe()
  const tty = new Tty(() => {})
  const pids: number[] = []
  const started = performance.now()
  while (pids.length < asked) {
    const p = await kernel.begin({ argv: ["/usr/bin/cat"], env: ENV, cwd: "/work", stdin: tty, stdout: tty, stderr: tty })
    await sleep(0)
    if (p.life !== Life.RUNNING) break
    pids.push(p.pid)
  }
  const startMs = performance.now() - started
  const beside = await probe()
  for (const pid of pids) kernel.killFromHost(pid, Signal.KILL)
  await sleep(50)
  return { alive: pids.length, asked, startMs, beside, after: await probe(), left: kernel.processCount }
}
