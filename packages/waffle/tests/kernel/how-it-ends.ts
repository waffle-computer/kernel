/**
 * How a program ends whose Worker is lost in the middle of its `exit`: as it was going to, because the core notes that before it closes
 * the first file. Before that note it is as one that was killed.
 */
import { Job, P, PROC_BASE, Signal } from "../../kernel/tables/layout.ts"
import { copyOf, type Tables } from "./compared-tables.ts"

/** That note, in the row of a process with one thread and no next program. */
export function dropNotedEnds(words: Int32Array, processes: number): void {
  for (let slot = 0; slot < processes; slot++) {
    const row = PROC_BASE + slot * P.WORDS
    if (words[row + P.Threads] === 0 && words[row + P.After] === Job.None) words[row + P.Exit] = 0
  }
}
/** What is left of the process `pid` that was killed, if everybody had heard `status`. */
export function withOwnEnd(tables: Tables, pid: number, status: number): Tables {
  const copy = copyOf(tables)
  const { kernel: words, at } = copy
  for (let slot = 0; slot < at.processes; slot++) {
    const row = PROC_BASE + slot * P.WORDS
    for (const [who, how] of [
      [P.Pid, P.Status],
      [P.ChildPid, P.ChildStatus],
    ] as const)
      if (words[row + who] === pid && words[row + how] === Signal.KILL) words[row + how] = status
  }
  return copy
}
