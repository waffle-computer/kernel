import { App, APP_BASE } from "./rows.ts"
import { G, NONE, P, PROC_BASE, ProcState } from "./layout.ts"
import type { Tables } from "./readers.ts"
/** What a request of `start_for` in `apps.rs` begins with, in words. All behind it is for the Worker that starts the program. */
export enum Start {
  Uid = 0,
  Gid = 1,
  /** The number of its terminal, or `NONE`. */
  Terminal = 2,
  /** Where its connections to other computers leave, see `Outside.gateway`. With 0 there are none. */
  Gateway = 3,
  /** The page's descriptors that the program gets as 0, 1 and 2, or `NONE` for one that is closed. */
  Descriptors = 4,
  WORDS = 7,
}

/** As `getppid` says it. Without a process number 1, orphans believe that they have one. */
export function parentPid(kernel: Tables, home: number): number {
  if (kernel.words[G.First] === home + 1) return 0
  const parent = kernel.proc(home, P.Parent)
  return parent < 0 ? INIT_PID : kernel.proc(parent, P.Pid)
}

export const rowOf = (slot: number): number => PROC_BASE + slot * P.WORDS

export const appRow = (app: number): number => APP_BASE + app * App.WORDS

/** The row of the app that `slot` belongs to, or `NONE`. */
export function rowFor(kernel: Tables, slot: number): number {
  const app = kernel.words[rowOf(slot) + P.App]! - 1
  return app === NONE ? NONE : appRow(app)
}

// Hooks of the kernel. The lock is held.

/** The number of the app of `slot`, or 0. */
export function appOf(kernel: Tables, slot: number): number {
  const at = rowFor(kernel, slot)
  return at === NONE ? 0 : kernel.words[at + App.First]!
}

// The first program. Only the Worker that starts it asks and says this.

/** Whether `slot` is the first process of an app, and its program has not begun. Nobody else is in the app then. */
export function isBeginning(kernel: Tables, slot: number): boolean {
  const at = rowFor(kernel, slot)
  return at !== NONE && kernel.words[at + App.Begins] === 1
}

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

/** A process that is not over, and neither a thread nor the page's own agent. */
export function isProgram(kernel: Tables, slot: number): boolean {
  const { words } = kernel
  const row = PROC_BASE + slot * P.WORDS
  const state: ProcState = words[row + P.State]!
  return (
    state !== ProcState.Free &&
    state !== ProcState.Zombie &&
    words[row + P.Home] === slot &&
    !words[row + P.IsPage]
  )
}

/** How many processes have not ended. */
export function programsLeft(kernel: Tables): number {
  let left = 0
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) if (isProgram(kernel, slot)) left++
  return left
}
