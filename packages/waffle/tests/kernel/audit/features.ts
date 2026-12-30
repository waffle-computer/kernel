import { F, FILE_BASE, FileKind, G, P, ProcState } from "../../../kernel/tables/layout.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { LockKind } from "../../../kernel/tables/file-locks.ts"
import { MAX_FILES, ModuleRows } from "../core.ts"
import { auditEpolls } from "./epolls.ts"
import { type KernelTables, processRow } from "./processes.ts"
import { auditTerminals } from "./terminals.ts"
import { auditWatches } from "./watches.ts"

const { Fifo, FIFO_BASE, Lock, LOCK_BASE, MAX_FIFOS, MAX_LOCKS } = ModuleRows

/** A process lock names the leader by PID. Other locks name an open file row. */
function hasProcess({ words, at }: KernelTables, pid: number): boolean {
  const end = Math.min(words[G.ProcHigh]!, at.processes)
  for (let slot = 0; slot < end; slot++) {
    const row = processRow(slot)
    if (Atomics.load(words, row + P.State) === ProcState.Free) continue
    if (Atomics.load(words, row + P.Pid) === pid && Atomics.load(words, row + P.Home) === slot)
      return true
  }
  return false
}

export function auditLocks(tables: KernelTables): string[] {
  const { words } = tables
  let count = 0
  const wrong: string[] = []
  for (let row = LOCK_BASE; row < LOCK_BASE + MAX_LOCKS * Lock.WORDS; row += Lock.WORDS) {
    const kind = words[row + Lock.Kind]
    if (kind === 0) continue
    count++
    const owner = words[row + Lock.Owner]!
    const gone =
      kind === LockKind.PROCESS
        ? !hasProcess(tables, owner)
        : words[FILE_BASE + owner * F.WORDS + F.Kind] === FileKind.Free
    if (gone) wrong.push(`a lock on ${words[row + Lock.Inode]} is of nobody`)
  }
  if (count !== words[G.Locks]) wrong.push(`${count} locks, ${words[G.Locks]} noted`)
  return wrong
}

export function auditFifos({ words }: KernelTables): string[] {
  const wrong: string[] = []
  const used = new Set<number>()
  for (let row = FILE_BASE; row < FILE_BASE + MAX_FILES * F.WORDS; row += F.WORDS)
    if (words[row + F.Kind] === Kind.FIFO) used.add(words[row + F.Target]!)
  for (let fifo = 0; fifo < MAX_FIFOS; fifo++) {
    const taken = words[FIFO_BASE + fifo * Fifo.WORDS + Fifo.Inode] !== 0
    if (taken !== used.has(fifo))
      wrong.push(
        `FIFO ${fifo} is ${taken ? "kept" : "free"}, but ${used.has(fifo) ? "somebody" : "nobody"} has it open`,
      )
  }
  return wrong
}

/** The page and Worker use the same tables, with or without the TypeScript handlers. */
export function auditFeatures(tables: KernelTables): string[] {
  return auditTerminals(tables).concat(
    auditEpolls(tables),
    auditLocks(tables),
    auditFifos(tables),
    auditWatches(tables),
  )
}
