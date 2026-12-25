/** Programs that lock files, and the page, which ends the process of the first one after its Worker has ended. */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import {
  Access,
  F,
  FILE_ACCESS,
  FileKind,
  type Kernel,
  KernelRows,
  LockKind,
  type LockRequest,
  Locks,
  ModuleRows,
  NO_END,
  OpenFlag,
  P,
  PAGE_OWNER,
  ROOT_INO,
} from "../../../kernel/core.ts"
import { Seen } from "../../lock/watch.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import {
  AT,
  formatTables,
  PAGES_WORKER,
  TABLES_BYTES,
  type Tables,
  tablesFor,
  tablesForPage,
  untilAnswered,
  usedRows,
} from "../tables.ts"
import { Held } from "./held.ts"
import {
  FILES,
  type FileLocksPlan,
  LAST_BYTE,
  N,
  pageOf,
  type Request,
  Saw,
  slotOf,
  VICTIM,
} from "./plan.ts"
import { check, type Left } from "./rules.ts"

const { LOCK_BASE, LOCK_WAIT_BASE, Lock, LockWait, MAX_LOCKS } = ModuleRows
/** Files share eight lists of those who wait, by their numbers. The first and the last of these have the same one. */
const NAMES = Array.from({ length: 9 }, (_, i) => `/file ${i}`)
const FIRST = 0
/** Longer than any program takes. */
const LONG_MS = 1000

/** Under descriptor 0 every program has the first of the files, and under 1 the last one. Each has opened them for itself. */
function openFiles({ kernel, files }: Tables, slot: number, inodes: readonly number[]): void {
  for (const [fd, inode] of inodes.entries())
    kernel.update(() => {
      const file = kernel.freeFile(slot)
      const handle = files.newHandle(inode, OpenFlag.READ | OpenFlag.WRITE, file + 1)
      const flags = (Access.Read | Access.Write) << FILE_ACCESS
      kernel.openAs(slot, fd, file, FileKind.Regular, handle, 0, flags, 0)
    })
}
function makeFiles({ files }: Tables): readonly number[] {
  const inodes = NAMES.map((name) => {
    const handle = files.open(ROOT_INO, name, OpenFlag.CREAT, 0o644)
    const inode = files.inoOf(handle)
    files.close(handle)
    return inode
  })
  return [inodes[FIRST]!, inodes.at(-1)!]
}
function requestOf(kind: LockKind, inode: number, { mode, from, to }: Request): LockRequest {
  if (kind === LockKind.FLOCK) return { kind, inode, mode, start: 0, end: NO_END }
  return { kind, inode, mode, start: from, end: to === LAST_BYTE ? NO_END : to }
}

/** Answers 0, or minus an error number. */
function closeCopy(kernel: Kernel, slot: number, fd: number): number {
  const copy = kernel.dup(slot, fd, 0, false, false)
  return copy < 0 ? copy : kernel.close(slot, copy)
}
function run(context: Context<FileLocksPlan>, { kernel, files }: Tables): void {
  const { me, plan, note, pause, atRisk } = context
  const [locks, slot] = [new Locks(kernel), slotOf(me)]
  const { kind, requests } = plan.programs[me]!
  kernel.mutex.chaos = atRisk
  for (let fd = 0; fd < FILES; fd++) {
    const file = kernel.file(slot, fd)
    const owner = kind === LockKind.PROCESS ? kernel.proc(slot, P.Pid) : file
    note(N.OWNS, fd, owner, files.inoOf(kernel.fileWord(file, F.Target)))
  }
  let held = new Held(kind)
  for (const [number, request] of requests.entries()) {
    const file = kernel.file(slot, request.file)
    const wanted = requestOf(kind, files.inoOf(kernel.fileWord(file, F.Target)), request)
    const mayWait = held.mayWait(request)
    note(N.ASKS, number)
    const answer = request.closes
      ? closeCopy(kernel, slot, request.file)
      : untilAnswered(kernel, slot, () => locks.change(slot, file, wanted, mayWait))
    held = answer === 0 ? held.after(request) : held.afterRefusal(request)
    if (answer === 0) note(N.GOT, number)
    else note(N.REFUSED, number, -answer)
    for (let rest = 0; rest < request.rests; rest++) pause()
  }
  note(N.ENDS)
  kernel.end(slot, 0)
  note(N.GONE)
}
async function endFirst(context: Context<FileLocksPlan>): Promise<void> {
  const { memories, note, terminate, gone, isGone, beMainThread } = context
  beMainThread()
  const { kernel, files } = tablesForPage(memories[0]!)
  new Locks(kernel)
  const proof = gone(VICTIM)
  await Promise.race([proof, new Promise((resolve) => void setTimeout(resolve, LONG_MS))])
  if (!isGone(VICTIM)) terminate(VICTIM)
  await proof
  note(N.BURIES)
  await new Undertaker(kernel, files).find({ number: VICTIM, gone: proof })
  note(N.BURIED)
}
function leftIn(words: Int32Array): Left {
  return {
    locks: usedRows(words, LOCK_BASE, MAX_LOCKS, Lock.WORDS, Lock.Kind),
    count: words[KernelRows.G.Locks]!,
    waits: usedRows(words, LOCK_WAIT_BASE, AT.processes, LockWait.WORDS, LockWait.Pid),
  }
}

class RowWatch extends CallWatch {
  stored(address: number, _old: number, now: number): void {
    const word = address - LOCK_BASE
    if (word >= 0 && word < MAX_LOCKS * Lock.WORDS) this.watching.note(Saw.ROW, word, now)
  }
  /** Whoever undoes a change writes each word with an atomic store. */
  override changed(address: number, old: number, now: number): void {
    super.changed(address, old, now)
    this.stored(address, old, now)
  }
}

export const subject: Subject<FileLocksPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], { programs }) {
    formatTables(memory!)
    const tables = tablesFor(memory!, PAGE_OWNER)
    const { kernel } = tables
    const shell = kernel.createHost(PAGES_WORKER)
    const inodes = makeFiles(tables)
    for (const program of programs.keys()) {
      const slot = kernel.fork(shell)
      kernel.setProc(slot, P.Worker, program)
      openFiles(tables, slot, inodes)
    }
  },
  act(context) {
    const { me, plan, memories } = context
    if (me === pageOf(plan)) return endFirst(context)
    return run(context, tablesFor(memories[0]!, me))
  },
  watch: (watching) => new RowWatch(watching),
  check(rules, { plan, memories: [memory], notes }) {
    const { kernel } = tablesFor(memory!, PAGE_OWNER)
    check(rules, notes, plan, memory!, leftIn(kernel.words))
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
