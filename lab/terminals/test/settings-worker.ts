/** Sets a terminal's `termios` again and again, always with one value in all its words, and counts reads that show two. */
import { parentPort, workerData } from "node:worker_threads"
import { Kernel } from "../../combined/kernel/kernel.ts"
import { TERMIOS_WORDS } from "../../combined/kernel/layout.ts"
import type { KernelLayout } from "../../combined/kernel/memory.ts"
import { Ioctl } from "../kernel/termios.ts"
import { Terminals } from "../kernel/tty.ts"

export interface SettingsPlan {
  readonly memory: SharedArrayBuffer
  readonly layout: KernelLayout
  readonly worker: number
  readonly slot: number
  readonly terminal: number
  /** The open file, for a terminal with all rules, or -1 for the plain one. */
  readonly file: number
  readonly turns: number
  readonly start: Int32Array
}
const { memory, layout, worker, slot, terminal, file, turns, start } = workerData as SettingsPlan
const kernel = new Kernel(memory, layout, worker)
const terminals = file < 0 ? undefined : new Terminals(kernel)
const mine = new Int32Array(TERMIOS_WORDS).fill(worker + 1)
const seen = new Int32Array(TERMIOS_WORDS)
function set(): void {
  if (terminals) terminals.ioctl(slot, file, Ioctl.TCSETS, 0, new DataView(mine.buffer))
  else kernel.setTermios(terminal, mine)
}
function get(): Int32Array {
  if (!terminals) return kernel.termios(terminal)
  terminals.ioctl(slot, file, Ioctl.TCGETS, 0, new DataView(seen.buffer))
  return seen
}
Atomics.add(start, 0, 1)
Atomics.notify(start, 0)
while (Atomics.load(start, 0) < 2) Atomics.wait(start, 0, 1, 100)
let mixed = 0
for (let turn = 0; turn < turns; turn++) {
  set()
  const now = get()
  if (now.some((word) => word !== now[0])) mixed++
}
parentPort!.postMessage(mixed)
