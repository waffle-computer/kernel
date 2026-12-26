/** The kernel as everybody reaches it here. Nobody uses more than its tables. */
import { AT, formatTables, TABLES_BYTES } from "../lock/tables.ts"
import {
  Files,
  Kernel,
  KernelRows,
  makeFast,
  MAX_WORKERS,
  P,
  PAGE_OWNER,
  sleep,
  WOULD_BLOCK,
} from "../../kernel/core.ts"

export { AT, formatTables, TABLES_BYTES }
/** The page's own process counts as running in a Worker that nobody is. */
export const PAGES_WORKER = MAX_WORKERS - 1

export interface Tables {
  readonly kernel: Kernel
  readonly files: Files
}
export function tablesFor(memory: SharedArrayBuffer, number: number): Tables {
  const kernel = new Kernel(memory, AT, number)
  const files = new Files(memory, AT, number + 1)
  kernel.handles = files
  return { kernel, files }
}
/** For a page: its thread may not sleep. */
export function tablesForPage(memory: SharedArrayBuffer): Tables {
  const tables = tablesFor(memory, PAGE_OWNER)
  tables.kernel.mutex.mayPark = tables.files.lock.mayPark = false
  return tables
}
/** The calls that take the lock by themselves. What they need beside the tables is only for files. */
export const fastCallsOf = ({ kernel, files }: Tables): ReturnType<typeof makeFast> =>
  makeFast(kernel, files, {} as Parameters<typeof makeFast>[2])
export const rowOf = (slot: number): number => KernelRows.PROC_BASE + slot * P.WORDS
/** How many rows of a table have something in this field. */
export const usedRows = (
  words: Int32Array,
  base: number,
  rows: number,
  size: number,
  field: number,
): number =>
  Array.from({ length: rows }, (_, row) => words[base + row * size + field]).filter(
    (word) => word !== 0,
  ).length

/** Stops this Worker while its wake word is `seen`, as a real one does between two programs. It can end early, so look again. */
export function sleepWhile(kernel: Kernel, seen: number, limitMs = Infinity): void {
  kernel.helpStarving()
  sleep(kernel.words, kernel.workerWakeAt, seen, limitMs)
}
/** Sleeps after a call that has to wait, until its process is called or the time is over. */
export function untilWoken(kernel: Kernel, slot: number, until = Infinity): void {
  const seen = kernel.parkedAt
  for (;;) {
    const wake = kernel.workerWake
    if (kernel.proc(slot, P.Wake) !== seen) return
    const left = until - performance.now()
    if (left <= 0) return
    sleepWhile(kernel, wake, left)
  }
}
/** Makes a call again whenever something has happened, until there is an answer. */
export function untilAnswered(kernel: Kernel, slot: number, call: () => number): number {
  for (;;) {
    const answer = call()
    if (answer !== WOULD_BLOCK) return answer
    untilWoken(kernel, slot)
  }
}
