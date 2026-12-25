/**
 * How a program ends whose Worker is lost in the middle of its `exit`. In Rust that is as it was going to, because it notes that
 * before it closes the first file. In TypeScript it is as one that was killed.
 */
import { Job, P, PROC_BASE, Signal } from "../../kernel/core-ts/combined/kernel/layout.ts"
import { copyOf, type Tables } from "./world.ts"

/** Of a process with one thread and no next program only Rust notes it. */
export function dropNotedEnds(words: Int32Array, processes: number): void {
  for (let slot = 0; slot < processes; slot++) {
    const row = PROC_BASE + slot * P.WORDS
    if (words[row + P.Threads] === 0 && words[row + P.After] === Job.None) words[row + P.Exit] = 0
  }
}
/** What TypeScript has left when the Worker of the process `pid` was lost, if everybody had heard `status` as in Rust. */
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
