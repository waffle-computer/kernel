/** The kernel as everybody reaches it here. Nobody uses more than its tables. */
import { NOBODY } from "../lock/owners.ts"
import { AT, formatTables, TABLES_BYTES } from "../lock/tables.ts"
import { F, FD_FILE, MAX_WORKERS, P, Signal } from "../../../kernel/tables/layout.ts"
import { KernelRows } from "../../kernel/core.ts"
import { sleep } from "../../../kernel/tables/sleep.ts"
import { WorkerInRust } from "../../../kernel/core/host/worker-in-rust.ts"
import type { PageOwner } from "../../../kernel/core/page-in-rust.ts"
import { pageInRust, useRust } from "../rust/core.ts"
import { type Context, needed } from "../threads.ts"

export { AT, formatTables, TABLES_BYTES }
/** The page's own process counts as running in a Worker that nobody is. */
export const PAGES_WORKER = MAX_WORKERS - 1

type Actor = Pick<Context<unknown>, "me" | "memories" | "wasm">
/** For a Worker with this number. */
export function kernelFor({ me, memories, wasm }: Actor, number = me): WorkerInRust {
  const kernel = new WorkerInRust(memories[0]!, AT, number)
  useRust(kernel, needed(wasm))
  return kernel
}
/** For a page: its thread may not sleep. */
export const pageFor = ({ memories, wasm }: Omit<Actor, "me">): PageOwner =>
  pageInRust(memories[0]!, AT, needed(wasm))
export const rowOf = (slot: number): number => KernelRows.PROC_BASE + slot * P.WORDS
/** Words of the tables, where their layout says that they are. */
export interface HasWords {
  readonly words: Int32Array
}
/** For whoever looks after a run. */
export const wordsOf = (memory: SharedArrayBuffer): HasWords => ({ words: new Int32Array(memory) })
export const processWord = ({ words }: HasWords, slot: number, field: number): number =>
  Atomics.load(words, rowOf(slot) + field)
/** The kernel names a Worker that has a block, behind the processes and the pipes. */
const FIRST_BORROWER = 1 + KernelRows.MOST_PROCS + KernelRows.MOST_PIPES
/** The Worker that has a block with this owner on loan for a long write, or `NOBODY`. */
export function lentTo(owner: number): number {
  const worker = owner - FIRST_BORROWER
  return worker >= 0 && worker < MAX_WORKERS ? worker : NOBODY
}
/** A stop belongs to the whole process. A thread that must leave immediately ignores it. */
export function isStopped(kernel: HasWords, slot: number): boolean {
  const kill = processWord(kernel, slot, P.Kill)
  if (kill === Signal.KILL || kill === KernelRows.LEAVING) return false
  return processWord(kernel, processWord(kernel, slot, P.Home), P.Stopped) !== 0
}
/** It has to leave its program. When it is stopped, only once it goes on. */
export const isEnding = (kernel: HasWords, slot: number): boolean =>
  processWord(kernel, slot, P.Kill) !== 0 && !isStopped(kernel, slot)
/** What its parent will hear of its end. */
export const exitOf = (kernel: HasWords, slot: number): number =>
  processWord(kernel, processWord(kernel, slot, P.Home), P.Exit) - 1
/** The open file behind a descriptor, or -1. */
export const fileOf = ({ words }: HasWords, slot: number, fd: number): number =>
  (words[rowOf(slot) + P.Fds + fd]! & FD_FILE) - 1
export const fileWord = ({ words }: HasWords, file: number, field: F): number =>
  words[KernelRows.FILE_BASE + file * F.WORDS + field]!
/** The bytes of a block that a process has reserved. */
export const blockIn = (memory: SharedArrayBuffer, block: number): Uint8Array =>
  new Uint8Array(memory, AT.blockBytes + block * KernelRows.BLOCK_BYTES, KernelRows.BLOCK_BYTES)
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

/** The word that says how often this Worker was called. */
export const wakeWordOf = ({ worker }: Pick<WorkerInRust, "worker">): number =>
  KernelRows.WORKER_BASE + worker * KernelRows.W.WORDS + KernelRows.W.Wake
export const timesCalled = (kernel: WorkerInRust): number =>
  Atomics.load(kernel.words, wakeWordOf(kernel))
/** Stops this Worker until it was called more often than `seen`, as a real one does between two programs. It can end early, so look again. */
export function sleepWhile(kernel: WorkerInRust, seen: number, limitMs = Infinity): void {
  sleep(kernel.words, wakeWordOf(kernel), seen, limitMs)
}
/** `untilWoken` ends once this process was called after now. */
export function noteCalls(kernel: WorkerInRust, slot: number): void {
  kernel.parkedAt = processWord(kernel, slot, P.Wake)
}
/** Sleeps after a call that has to wait, until its process is called or the time is over. */
export function untilWoken(kernel: WorkerInRust, slot: number, until = Infinity): void {
  const seen = kernel.parkedAt
  for (;;) {
    const wake = timesCalled(kernel)
    if (processWord(kernel, slot, P.Wake) !== seen) return
    const left = until - performance.now()
    if (left <= 0) return
    sleepWhile(kernel, wake, left)
  }
}
