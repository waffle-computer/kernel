/**
 * FIFOs and locks for the small kernels of `../world.ts`, which have nothing of what `terminals/install.ts` adds. Loading this
 * file adds them to every kernel that is made afterwards.
 */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { modules } from "../../../kernel/core.ts"
import {
  LOCK_WAIT_BASE,
  LockWait,
  MAX_SIGNAL_FILES,
  SIGNAL_BASE,
  SignalFile,
} from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import { G, P, PROC_BASE } from "../core.ts"
import { addFifoCalls, fifoImports } from "../../../kernel/core-ts/terminals/fifo-calls.ts"
import { Fifos } from "../../../kernel/core-ts/terminals/kernel/fifos.ts"
import { Locks } from "../../../kernel/core-ts/terminals/kernel/locks.ts"
import { lockImports } from "../../../kernel/core-ts/terminals/lock-calls.ts"
import { auditFifos, auditLocks } from "../audit/features.ts"
import { keptIn, Owner } from "./kept-file.ts"

type World = Hand["world"]
interface Added {
  readonly fifos: Fifos
  readonly locks: Locks
}
const known = new WeakMap<World["kernel"], Added>()
const addedTo = (kernel: World["kernel"]): Added => known.get(kernel)!
modules.kernel.push((kernel) => {
  const added = { fifos: new Fifos(kernel), locks: new Locks(kernel) }
  known.set(kernel, added)
})
modules.calls.push((calls) => addFifoCalls(calls, addedTo(calls.kernel).fifos))
modules.imports.push((seat, guest, calls) => {
  const { fifos, locks } = addedTo(calls.kernel)
  return { ...fifoImports(seat, guest, calls, fifos), ...lockImports(seat, guest, calls, locks) }
})
/** What is wrong with the tables of both, with the mark up to which a signal looks for a `signalfd`, and what a thread keeps after its call. */
export function auditAdded(kernel: World["kernel"]): readonly string[] {
  return auditFifos(kernel).concat(
    auditLocks(kernel),
    auditSignalFiles(kernel.words),
    auditCuts(kernel),
  )
}
function addKept(wrong: string[], slot: number, { owner, row }: ReturnType<typeof keptIn>): void {
  if (owner !== Owner.Nothing)
    wrong.push(`process ${slot} keeps file ${row} after its call, for ${owner}`)
}
function auditCuts({ words, at }: World["kernel"]): readonly string[] {
  const wrong: string[] = []
  for (let slot = 0; slot < at.processes; slot++)
    addKept(wrong, slot, keptIn(words[PROC_BASE + slot * P.WORDS + P.Cuts]!))
  return wrong
}
function auditSignalFiles(words: Int32Array): readonly string[] {
  const wrong: string[] = []
  for (let file = words[G.SignalFileHigh]!; file < MAX_SIGNAL_FILES; file++)
    if (words[SIGNAL_BASE + file * SignalFile.WORDS + SignalFile.State] !== 0)
      wrong.push(`signalfd ${file} is behind the mark`)
  return wrong
}

/**
 * Takes the notes that nobody reads any more out of a copy of the tables. Once a wait for a lock is over, only the first word of its
 * note says so. And only Rust notes who waits with the lock of an open file.
 */
export function dropOldNotes(words: Int32Array, processes: number): void {
  for (let slot = 0; slot < processes; slot++) {
    const note = LOCK_WAIT_BASE + slot * LockWait.WORDS
    const row = PROC_BASE + slot * P.WORDS
    const pid = words[PROC_BASE + words[row + P.Home]! * P.WORDS + P.Pid]
    const waits = pid !== 0 && words[note + LockWait.Pid] === pid
    if (!waits) words.fill(0, note, note + LockWait.WORDS)
  }
}

export { Flock } from "../core.ts"
/** What `fd_lock` can ask for: about the locks of a process, and about those of an open file. */
export enum Command {
  GET = 0,
  SET = 1,
  SET_WAIT = 2,
  GET_FILE = 3,
  SET_FILE = 4,
  SET_WAIT_FILE = 5,
}

/** A FIFO with this name, which everybody may open. */
export const FIFO = "/open/fifo"
export function makeFifo({ root }: Pick<World, "root">, path: string = FIFO): void {
  const made = root.mkfifo(path, 0o666)
  if (made < 0) throw new Error(`mkfifo ${path}: ${made}`)
}
