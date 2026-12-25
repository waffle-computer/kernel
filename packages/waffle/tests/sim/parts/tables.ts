/** The kernel as everybody reaches it here. Nobody uses more than its tables. */
import { FdFlag } from "../../../kernel/abi/wire.ts"
import { AT, formatTables, TABLES_BYTES } from "../lock/tables.ts"
import {
  Files,
  Kernel,
  KernelRows,
  makeFast,
  MAX_WORKERS,
  P,
  PAGE_OWNER,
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

/** As `fcntl` does it. The core in Rust asks the open file whether a call may wait. */
export function neverWaitFor(kernel: Kernel, slot: number, fd: number): void {
  const { FILE_BASE, F } = KernelRows
  const word = FILE_BASE + kernel.file(slot, fd) * F.WORDS + F.Flags
  kernel.update(() => kernel.set(word, kernel.words[word]! | FdFlag.NONBLOCK))
}

/** Sleeps after a call that has to wait, until its process is called. */
export function untilWoken(kernel: Kernel, slot: number): void {
  const seen = kernel.parkedAt
  for (;;) {
    const wake = kernel.workerWake
    if (kernel.proc(slot, P.Wake) !== seen) return
    kernel.sleep(wake)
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
