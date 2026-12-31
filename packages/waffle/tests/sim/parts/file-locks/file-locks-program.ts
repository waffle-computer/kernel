/** Programs that lock files, and the page, which ends the process of the first one after its Worker has ended. */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { Kernel, KernelRows, Locks, ModuleRows } from "../../../kernel/core.ts"
import { LockKind } from "../../../../kernel/tables/file-locks.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { Seen } from "../../lock/watch.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { fileSceneOf } from "../file-scene.ts"
import { type Host, hostOf } from "../host.ts"
import { nameOf } from "../names.ts"
import { setWorkerOf } from "../scene.ts"
import {
  AT,
  fileOf,
  formatTables,
  PAGES_WORKER,
  processWord,
  TABLES_BYTES,
  tablesFor,
  tablesForPage,
  usedRows,
  wordsOf,
} from "../tables.ts"
import { inodeBehind, lockCallsFor } from "./calls.ts"
import { Held } from "./held.ts"
import { FILES, type FileLocksPlan, N, pageOf, Saw, slotOf, VICTIM } from "./plan.ts"
import { check, type Left } from "./rules.ts"

const { LOCK_BASE, LOCK_WAIT_BASE, Lock, LockWait, MAX_LOCKS } = ModuleRows
/** Files share eight lists of those who wait, by their numbers. The first and the last of these have the same one. */
const NAMES = Array.from({ length: 9 }, (_, i) => `/file ${i}`)
const FIRST = 0
/** Longer than any program takes. */
const LONG_MS = 1000

/** Answers 0, or minus an error number. */
function closeCopy(host: Host, slot: number, fd: number): number {
  const copy = host.dup(slot, fd, 0, false, false)
  return copy < 0 ? copy : host.close(slot, copy)
}
function run(context: Context<FileLocksPlan>): void {
  const { me, plan, note, pause, atRisk } = context
  const tables = tablesFor(context)
  const { kernel } = tables
  const slot = slotOf(me)
  const { kind, requests } = plan.programs[me]!
  kernel.mutex.chaos = atRisk
  const host = hostOf(kernel)
  const calls = lockCallsFor(tables, slot, kind)
  for (let fd = 0; fd < FILES; fd++) {
    const file = fileOf(kernel, slot, fd)
    const owner = kind === LockKind.PROCESS ? processWord(kernel, slot, P.Pid) : file
    note(N.OWNS, fd, owner, inodeBehind(kernel, file))
  }
  let held = new Held(kind)
  for (const [number, request] of requests.entries()) {
    const mayWait = held.mayWait(request)
    note(N.ASKS, number)
    const answer = request.closes
      ? closeCopy(host, slot, request.file)
      : calls.change(request, mayWait)
    held = answer === 0 ? held.after(request) : held.afterRefusal(request)
    if (answer === 0) note(N.GOT, number)
    else note(N.REFUSED, number, -answer)
    for (let rest = 0; rest < request.rests; rest++) pause()
  }
  note(N.ENDS)
  host.end(slot, 0)
  note(N.GONE)
}
async function endFirst(context: Context<FileLocksPlan>): Promise<void> {
  const { note, terminate, gone, isGone, beMainThread } = context
  beMainThread()
  const { kernel } = tablesForPage(context)
  if (kernel instanceof Kernel) new Locks(kernel)
  const proof = gone(VICTIM)
  await Promise.race([proof, new Promise((resolve) => void setTimeout(resolve, LONG_MS))])
  if (!isGone(VICTIM)) terminate(VICTIM)
  await proof
  note(N.BURIES)
  await new Undertaker(kernel).find({ number: VICTIM, gone: proof })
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
  /** Also from whoever undoes a change, with an atomic store for each word. */
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    const word = address - LOCK_BASE
    if (word >= 0 && word < MAX_LOCKS * Lock.WORDS) this.watching.note(Saw.ROW, word, now)
  }
}

export const subject: Subject<FileLocksPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], { programs }, alone) {
    formatTables(memory!)
    const scene = fileSceneOf(memory!, PAGES_WORKER, alone)
    const shell = scene.host()
    for (const name of NAMES) scene.close(shell, scene.open(shell, name))
    for (const program of programs.keys()) {
      const slot = scene.fork(shell)
      setWorkerOf(memory!, slot, program)
      // Each has opened them for itself, and has the first one under descriptor 0 and the last one under 1.
      for (const name of [NAMES[FIRST]!, NAMES.at(-1)!]) scene.open(slot, name)
    }
  },
  act(context) {
    const { me, plan } = context
    return me === pageOf(plan) ? endFirst(context) : run(context)
  },
  watch: (watching) => new RowWatch(watching),
  check(rules, { plan, memories: [memory], notes }) {
    check(rules, notes, plan, memory!, leftIn(wordsOf(memory!).words))
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
