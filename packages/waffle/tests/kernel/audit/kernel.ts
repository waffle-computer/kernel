import type { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import { BLOCK_BASE, KernelRows } from "../core.ts"
import {
  BLOCK_BYTES,
  F,
  FILE_BASE,
  FileKind,
  G,
  I,
  MOST_PROCS,
  NONE,
  P,
  PIPE_BASE,
  ProcState,
  SMALL_PIPE_BYTES,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../../kernel/tables/layout.ts"
import { Head, LOCK_NUMBER } from "../../../kernel/tables/store.ts"
import { MODULE_TAG } from "../../../kernel/tables/process.ts"
import { Core } from "../core/builds.ts"
import { auditFiles, auditOpenFiles, type PipeEnds } from "./files.ts"
import { workersHandles } from "./handles.ts"
import { auditPassedFiles } from "./passed-files.ts"
import {
  auditApps,
  auditThreads,
  fileReferences,
  type KernelTables,
  processRow,
} from "./processes.ts"
import type { Tables } from "./tables.ts"

// Blocks are tagged by their process, then by pipe, Worker or module.
const PIPE_TAG = MOST_PROCS + 1
const QUARANTINE_TAG = PIPE_TAG + KernelRows.MOST_PIPES

function auditPipes(
  { words, at }: KernelTables,
  { readers, writers }: PipeEnds,
  wrong: string[],
): Int32Array {
  const owned = new Int32Array(at.blocks)
  for (let pipe = 0; pipe < at.pipes; pipe++) {
    const row = PIPE_BASE + pipe * I.WORDS
    if (!words[row + I.State]) {
      if (readers[pipe]! + writers[pipe]! > 0) wrong.push(`pipe ${pipe} is free but has open ends`)
      continue
    }
    const block = words[row + I.Block]!
    if (block !== NONE) owned[block] = PIPE_TAG + pipe
    if (words[row + I.Bytes] !== (block === NONE ? SMALL_PIPE_BYTES : BLOCK_BYTES))
      wrong.push(`pipe ${pipe} has ${words[row + I.Bytes]} bytes`)
    if (words[row + I.Readers] !== readers[pipe] || words[row + I.Writers] !== writers[pipe])
      wrong.push(
        `pipe ${pipe}: ${words[row + I.Readers]}/${words[row + I.Writers]} noted, ${readers[pipe]}/${writers[pipe]} held`,
      )
  }
  return owned
}

function auditBlocks(words: Int32Array, owned: Int32Array, wrong: string[]): void {
  let taken = 0
  for (let block = 0; block < owned.length; block++) if (words[BLOCK_BASE + block]) taken++
  if (taken !== words[G.Blocks]) wrong.push(`${words[G.Blocks]} blocks noted, ${taken} taken`)
  for (let block = 0; block < owned.length; block++) {
    const tag = words[BLOCK_BASE + block]!
    if (tag >= KernelRows.TEXT_TAG) {
      const row = FILE_BASE + (tag - KernelRows.TEXT_TAG) * F.WORDS
      if (words[row + F.Kind] !== FileKind.Computed || words[row + F.Aux] !== block + 1)
        wrong.push(`block ${block} has the text of a file that is closed`)
      continue
    }
    // Worker loans and the blocks of modules have their own checks.
    if (tag >= QUARANTINE_TAG) continue
    if (tag > 0 && tag <= MOST_PROCS) {
      if (words[processRow(tag - 1) + P.State] === ProcState.Free)
        wrong.push(`block ${block} belongs to a process that is gone`)
      continue
    }
    if (tag !== owned[block]) wrong.push(`block ${block}: tag ${tag}, expected ${owned[block]}`)
  }
}

/** A stopped Worker keeps its blocks until recovery. A live one can borrow one during a copy outside the lock. */
function auditLent({ words, at }: KernelTables, locked: boolean, wrong: string[]): void {
  const borrowers = new Set<number>()
  for (let block = 0; block < at.blocks; block++) {
    const tag = words[BLOCK_BASE + block]!
    if (tag < QUARANTINE_TAG || tag >= MODULE_TAG) continue
    const worker = tag - QUARANTINE_TAG
    const row = WORKER_BASE + worker * W.WORDS
    const state = Atomics.load(words, row + W.State)
    if (state === WorkerState.Dead) continue
    const rests =
      state === WorkerState.Idle && words[row + W.Load] === 0 && words[row + W.Used] !== NONE
    if (!locked || state === WorkerState.Off || rests)
      wrong.push(`block ${block} kept for a live Worker`)
    else if (borrowers.has(worker))
      wrong.push(`block ${block} is one more lent to Worker ${worker}`)
    borrowers.add(worker)
  }
}

/** On a quiet system, or under the lock while other Workers run. */
export function auditKernel(
  tables: KernelTables,
  {
    locked = false,
    core = Core.RUST,
    afterKind,
  }: {
    readonly locked?: boolean
    /**
     * Which core has made these tables. The one in TypeScript doesn't count the peers of a socket. Whoever forgets to say that hears
     * of each connection, and no check is left out without a word.
     */
    readonly core?: Core
    /** A test can release a closed folder row just after its kind was read. */
    readonly afterKind?: (file: number) => void
  } = {},
): string[] {
  const { words, at } = tables
  const wrong: string[] = []
  const refs = fileReferences(tables, wrong)
  auditPassedFiles(tables, refs, wrong, core)
  auditThreads(tables, wrong)
  auditApps(tables, wrong)
  const ends = auditOpenFiles(tables, refs, wrong, afterKind)
  const owned = auditPipes(tables, ends, wrong)
  auditBlocks(words, owned, wrong)
  auditLent(tables, locked, wrong)
  let queued = 0
  for (let slot = 0; slot < at.processes; slot++)
    if (words[processRow(slot) + P.State] === ProcState.Ready) queued++
  if (queued !== words[G.Queued])
    wrong.push(`${words[G.Queued]} processes in the queue noted, ${queued} there`)
  const undo = words[at.base + Head.UNDO]
  if (undo) wrong.push(`${undo} words left in the undo log`)
  const holder = Atomics.load(words, at.base + Head.LOCK) & LOCK_NUMBER
  if (holder && !locked) wrong.push(`lock held: ${holder}`)
  return wrong
}

/** The page must wait asynchronously for the lock. */
export function auditLive(kernel: TableOwner, core?: Core): Promise<string[]> {
  return kernel.mutex.whenTaken(() => auditNow(kernel, undefined, core))
}

/** So long a Worker can be without the processor before it closes a file. The cases end later than this. */
const CLOSED_WITHIN_MS = 4000
const NEXT_LOOK_MS = 5

/** Whether Workers still have files open for themselves, and all other handles are right. */
function isClosing(kernel: KernelTables, files: Tables): boolean {
  const own = workersHandles(files)
  return own.length > 0 && auditFiles(kernel, files, own).length === 0
}

/**
 * After the last command. A Worker that has started a program in another one closes the program's file only then, and the
 * program can be over by that time. So this looks again until no Worker has a handle of its own. One that stays is wrong.
 * `madeBy` is the core of these tables, which a running system has under another type as `core`.
 */
export async function auditSystem(
  {
    kernel,
    files,
    madeBy,
  }: { readonly kernel: TableOwner; readonly files: Tables; readonly madeBy?: Core },
  limitMs = CLOSED_WITHIN_MS,
): Promise<string[]> {
  const { mutex } = kernel
  const end = performance.now() + limitMs
  const look = (): string[] | undefined => {
    if (performance.now() >= end || !isClosing(kernel, files))
      return auditNow(kernel, files, madeBy)
    mutex.drop()
    return undefined
  }
  for (;;) {
    const wrong = await mutex.whenTaken(look)
    if (wrong) return wrong
    await new Promise((resolve) => setTimeout(resolve, NEXT_LOOK_MS))
  }
}

/** A Worker may sleep. Settle a previous interrupted update without committing a new one. `files` adds their handles. */
export function auditNow(kernel: TableOwner, files?: Tables, core?: Core): string[] {
  const { mutex } = kernel
  kernel.take()
  let wrong: string[]
  try {
    wrong = auditKernel(kernel, { locked: true, ...(core && { core }) })
    if (files) wrong.push(...auditFiles(kernel, files))
    if (!mutex.held()) wrong.push(`the audit read without the lock, which ${mutex.holder} has`)
  } finally {
    mutex.drop()
  }
  if (mutex.held()) wrong.push("the audit keeps the lock")
  return wrong
}
