import { APP_BASE, App } from "../../../kernel/tables/rows.ts"
import {
  FD_FILE,
  Futex,
  G,
  Left,
  M,
  MAX_FDS,
  MAX_MEMORIES,
  MEMORY_BASE,
  MemoryState,
  NONE,
  P,
  PROC_BASE,
  ProcState,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../../kernel/tables/layout.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { MAX_FILES, ModuleRows } from "../core.ts"

export interface KernelTables {
  readonly words: Int32Array
  readonly at: KernelLayout
}

export const processRow = (slot: number): number => PROC_BASE + slot * P.WORDS

/** A process held for a dead Worker can still have descriptors, even in a free row. */
export function fileReferences({ words, at }: KernelTables, wrong: string[]): Int32Array {
  const refs = new Int32Array(MAX_FILES)
  for (let slot = 0; slot < at.processes; slot++) {
    const row = processRow(slot)
    const holder = words[row + P.HeldBy]! - 1
    const live = words[row + P.State] !== ProcState.Free
    if (holder !== NONE && words[WORKER_BASE + holder * W.WORDS + W.State] !== WorkerState.Dead)
      wrong.push(`process ${slot} kept for a live Worker`)
    if (!live && holder === NONE) continue
    if (live && slot >= words[G.ProcHigh]!) wrong.push(`process ${slot} is above all`)
    for (let fd = 0; fd < MAX_FDS; fd++) {
      const descriptor = words[row + P.Fds + fd]!
      const file = descriptor & FD_FILE
      if (file) refs[file - 1]!++
      if (fd >= words[row + P.FdHigh]! && descriptor !== 0)
        wrong.push(`process ${slot} has descriptor ${fd} above all`)
    }
    for (const use of [P.Cwd, P.Uses, P.UsesToo, P.Program, P.Closing]) {
      const file = words[row + use]!
      if (file) refs[file - 1]!++
    }
  }
  return refs
}

function auditMemory(words: Int32Array, users: Int32Array, wrong: string[]): void {
  for (let memory = 0; memory < MAX_MEMORIES; memory++) {
    const row = MEMORY_BASE + memory * M.WORDS
    const state = Atomics.load(words, row + M.State)
    const size = Atomics.load(words, row + M.Size)
    const counts = Atomics.load(words, row + M.Counts)
    const used = state === MemoryState.Used || state === MemoryState.Kept ? 1 : 0
    if (used !== users[memory])
      wrong.push(`memory ${memory}: used ${used}, ${users[memory]} processes have it`)
    if (counts < size || (counts > size && state !== MemoryState.Kept))
      wrong.push(`memory ${memory}: ${counts} pages count, and it has ${size}`)
    if (size !== 0 && state === MemoryState.None)
      wrong.push(`memory ${memory}: ${size} pages, and nobody has made it`)
  }
}

/** A Worker that is lost can leave such a process, until it is buried. */
export const NOBODY_GOES_ON = "no thread is left, and nobody goes on with its end"
/** Nobody lets the threads of a process go that are held by one that is gone. */
function isHeldByItself(words: Int32Array, home: number): boolean {
  const row = processRow(home)
  const holder = words[row + P.Still]! - 1
  if (holder === NONE) return true
  if (holder === home) return words[row + P.FirstLeft] === 0
  const thread = processRow(holder)
  return words[thread + P.State] !== ProcState.Free && words[thread + P.Home] === home
}

/** The signed view of Socket::NEVER_WAITS. All other socket limits fit in a nonnegative i32. */
const NEVER_WAITS = -1

export function auditThreads({ words, at }: KernelTables, wrong: string[]): void {
  const threads = new Int32Array(at.processes)
  const waiters = new Int32Array(at.processes)
  const users = new Int32Array(MAX_MEMORIES)
  for (let slot = 0; slot < at.processes; slot++) {
    const row = processRow(slot)
    if (words[row + P.State] === ProcState.Free) continue
    const home = words[row + P.Home]!
    if (words[row + P.SocketLimit]! < NEVER_WAITS)
      wrong.push(`thread ${slot} has an invalid socket time limit`)
    if (home !== slot) threads[home]!++
    if (words[row + P.Futex] === Futex.Waiting) waiters[home]!++
    if (words[row + P.Memory]) users[words[row + P.Memory]! - 1]!++
    if (words[row + P.KeptMemory]) users[words[row + P.KeptMemory]! - 1]!++
  }
  const next = (slot: number) => words[processRow(slot) + P.NextThread]! - 1
  for (let slot = 0; slot < at.processes; slot++) {
    const row = processRow(slot)
    // Only whoever has the lock may see this, in the middle of its own call. A row that is over or free must not say it either.
    if (words[row + P.FirstLeft] === Left.AllThreads)
      wrong.push(`process ${slot}: ${NOBODY_GOES_ON}`)
    if (words[row + P.State] === ProcState.Free) {
      if (threads[slot]) wrong.push(`process ${slot} is gone and has ${threads[slot]} threads`)
      continue
    }
    if (words[row + P.Home] !== slot) continue
    let listed = 0
    for (let thread = next(slot); thread !== NONE && listed < at.processes; thread = next(thread))
      listed++
    if (words[row + P.Threads] !== threads[slot] || listed !== threads[slot])
      wrong.push(
        `process ${slot}: ${words[row + P.Threads]} threads noted, ${listed} listed, ${threads[slot]} there`,
      )
    if (!isHeldByItself(words, slot))
      wrong.push(`process ${slot}: a thread that has left still holds the others`)
    if (words[row + P.Waiters] !== waiters[slot])
      wrong.push(`process ${slot}: ${words[row + P.Waiters]} waiters noted, ${waiters[slot]} there`)
  }
  auditMemory(words, users, wrong)
}

export function auditApps({ words, at }: KernelTables, wrong: string[]): void {
  const members = new Int32Array(ModuleRows.MAX_APPS)
  for (let slot = 0; slot < at.processes; slot++) {
    const row = processRow(slot)
    const app = words[row + P.App]! - 1
    if (app === NONE) continue
    const state = words[row + P.State]
    if (state === ProcState.Running || state === ProcState.Ready) members[app]!++
    else wrong.push(`process ${slot} is over or gone and still in app ${app}`)
  }
  for (let app = 0; app < members.length; app++) {
    const row = APP_BASE + app * App.WORDS
    const taken = words[row + App.First] !== 0
    const left = taken ? words[row + App.Left]! : 0
    if (left !== members[app])
      wrong.push(`app ${app}: ${left} processes noted, ${members[app]} there`)
    if (taken && left === 0) wrong.push(`app ${app} has nobody left and is not free`)
  }
}
