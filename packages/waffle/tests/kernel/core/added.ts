/**
 * FIFOs and locks for the small kernels of `../world.ts`, which have nothing of what `terminals/install.ts` adds. Loading this
 * file adds them to every kernel that is made afterwards.
 */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { modules } from "../../../kernel/core.ts"
import { FileType, ROOT_INO } from "../../../kernel/core-ts/files/src/store.ts"
import { addFifoCalls, fifoImports } from "../../../kernel/core-ts/terminals/fifo-calls.ts"
import { Fifos } from "../../../kernel/core-ts/terminals/kernel/fifos.ts"
import { Locks } from "../../../kernel/core-ts/terminals/kernel/locks.ts"
import { lockImports } from "../../../kernel/core-ts/terminals/lock-calls.ts"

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
  kernel.onAudit = (readers, writers) => added.fifos.countEnds(readers, writers)
})
modules.calls.push((calls) => addFifoCalls(calls, addedTo(calls.kernel).fifos))
modules.imports.push((seat, guest, calls) => {
  const { fifos, locks } = addedTo(calls.kernel)
  return { ...fifoImports(seat, guest, calls, fifos), ...lockImports(seat, guest, calls, locks) }
})
/** What is wrong with the tables of both. */
export function auditAdded(kernel: World["kernel"]): readonly string[] {
  const { fifos, locks } = addedTo(kernel)
  return fifos.audit().concat(locks.audit())
}

/** What `flock` can ask for. */
export enum Flock {
  SHARED = 1,
  EXCLUSIVE = 2,
  NONBLOCK = 4,
  UNLOCK = 8,
}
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
export function makeFifo({ files }: Pick<World, "files">, path: string = FIFO): void {
  const made = files.node(ROOT_INO, path, FileType.FIFO, 0o666, () => 0)
  if (made < 0) throw new Error(`mkfifo ${path}: ${made}`)
}
