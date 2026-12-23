/**
 * Process number 1 and the end of a whole system, as main has them. A page that only runs programs has no process number 1,
 * and then nothing here changes anything. All but `programsLeft` and `parentPid` runs with the kernel's lock held.
 */
import { RebootCommand } from "../../../packages/waffle/core/control/boot-types.ts"
import type { Kernel } from "./kernel.ts"
import { Errno, G, NONE, P, PROC_BASE, ProcState, Signal } from "./layout.ts"

export const INIT_PID = 1
/** Why a system is over. The numbers are only in the shared memory. */
export enum Over {
  NO = 0,
  RESTART = 1,
  OFF = 2,
  HALT = 3,
  /** Process number 1 has ended. */
  INIT = 4,
  /** The page gave it up. */
  STOPPED = 5,
}
const COMMANDS: ReadonlyMap<number, Over> = new Map([[RebootCommand.AUTOBOOT, Over.RESTART], [RebootCommand.POWER_OFF, Over.OFF], [RebootCommand.HALT_SYSTEM, Over.HALT]])

const rowOf = (slot: number): number => PROC_BASE + slot * P.WORDS
/** The row of process number 1, or `NONE`. */
const first = (kernel: Kernel): number => kernel.words[G.First]! - 1
/** A process that is not over, and neither a thread nor the page's own agent. */
function isProgram(kernel: Kernel, slot: number): boolean {
  const { words } = kernel
  const row = rowOf(slot)
  const state: ProcState = words[row + P.State]!
  return state !== ProcState.Free && state !== ProcState.Zombie && words[row + P.Home] === slot && !words[row + P.IsPage]
}

/** `slot` has not begun yet, and does so as process number 1 of a group and a session of its own. */
export function beFirst(kernel: Kernel, slot: number): number {
  if (kernel.words[G.First]) return -Errno.EXIST
  for (const field of [P.Pid, P.Group, P.Session]) kernel.set(rowOf(slot) + field, INIT_PID)
  kernel.set(G.First, slot + 1)
  return 0
}
/** What nobody handles does nothing to process number 1, not even SIGKILL. That ends with the system. */
export function isSpared(kernel: Kernel, home: number): boolean {
  return kernel.words[G.First] === home + 1 && kernel.words[G.Over] === Over.NO
}
/** Who gets the children of `slot`, which is over: process number 1, if it still runs. */
export function heirOf(kernel: Kernel, slot: number): number {
  const heir = first(kernel)
  return heir !== NONE && heir !== slot && kernel.words[G.Over] === Over.NO ? heir : NONE
}
/** As `getppid` says it. Without a process number 1, orphans believe that they have one. */
export function parentPid(kernel: Kernel, home: number): number {
  if (first(kernel) === home) return 0
  const parent = kernel.proc(home, P.Parent)
  return parent < 0 ? INIT_PID : kernel.proc(parent, P.Pid)
}

/** `kill(-1)`: everybody but the one who asks and process number 1. Only a system with a process number 1 has it. */
export function signalEverybody(kernel: Kernel, signal: number, from: number): number {
  if (first(kernel) === NONE) return -Errno.NOSYS
  let errno: number = -Errno.SRCH
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) {
    if (slot === from || slot === first(kernel) || !isProgram(kernel, slot) || !kernel.maySignal(from, rowOf(slot), signal)) continue
    errno = 0
    if (signal > 0) kernel.sendLocked(slot, signal)
    kernel.savepoint()
  }
  return errno
}

/** `reboot`: the page learns why, and all programs end, also the one that asks. */
export function reboot(kernel: Kernel, command: number): number {
  const over = COMMANDS.get(command >>> 0)
  if (over === undefined) return -Errno.INVAL
  if (first(kernel) === NONE) return -Errno.NOSYS
  if (kernel.words[G.Over] !== Over.NO) return -Errno.BUSY
  finish(kernel, over, 0)
  return 0
}
/** For the page, when nobody inside ends the system. It counts only if nothing else did before. */
export function forceStop(kernel: Kernel): void {
  if (kernel.words[G.Over] === Over.NO) finish(kernel, Over.STOPPED, 0)
  else endEverybody(kernel)
}
/** Called when a process has ended. */
export function afterEnd(kernel: Kernel, slot: number, status: number): void {
  if (kernel.words[G.First] === slot + 1 && kernel.words[G.Over] === Over.NO) finish(kernel, Over.INIT, status)
}
function finish(kernel: Kernel, over: Over, status: number): void {
  kernel.set(G.OverStatus, status)
  // From here on nothing new starts, and whoever is left can be ended by anybody.
  kernel.set(G.Over, over)
  kernel.wakes.push(G.OverWake)
  kernel.savepoint()
  endEverybody(kernel)
}
/** Also for the page, in case the Worker that began with it was ended before it was through. */
export function endEverybody(kernel: Kernel): void {
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) {
    if (!isProgram(kernel, slot)) continue
    kernel.sendLocked(slot, Signal.KILL)
    kernel.savepoint()
  }
}
/** How many processes have not ended. */
export function programsLeft(kernel: Kernel): number {
  let left = 0
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) if (isProgram(kernel, slot)) left++
  return left
}
