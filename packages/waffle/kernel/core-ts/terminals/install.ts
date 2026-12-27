/** Import this first in a page or a Worker: it adds what is in this folder to every kernel that is made afterwards. */
import type { Files } from "../combined/files.ts"
import type { Kernel } from "../combined/kernel/kernel.ts"
import { modules } from "../combined/modules.ts"
import { addEventCalls, eventImports, eventTables, type EventTables } from "./event-calls.ts"
import { addFifoCalls, fifoImports } from "./fifo-calls.ts"
import { Fifos } from "./kernel/fifos.ts"
import { Locks } from "./kernel/locks.ts"
import { Sockets } from "./kernel/sockets.ts"
import { Terminals } from "./kernel/tty.ts"
import { lockImports } from "./lock-calls.ts"
import { addSocketCalls, socketImports } from "./socket-calls.ts"
import { addTerminalCalls, terminalImports } from "./terminal-calls.ts"
import type { FileWatches } from "./kernel/watches.ts"
import { addWatchCalls, watchesOn, watchImports } from "./watch-calls.ts"

interface Added extends EventTables {
  readonly terminals: Terminals
  readonly sockets: Sockets
  readonly locks: Locks
  readonly fifos: Fifos
  /** For a kernel whose Worker can change files. */
  watches?: FileWatches
}
const known = new WeakMap<Kernel, Added>()
export const addedTo = (kernel: Kernel): Added => known.get(kernel)!
export const terminalsOf = (kernel: Kernel): Terminals => addedTo(kernel).terminals
/** What is wrong with the tables of this folder. The lock is held or nothing runs. */
export const auditAdded = (kernel: Kernel): string[] => terminalsOf(kernel).audit().concat(addedTo(kernel).epolls.audit(), addedTo(kernel).locks.audit(), addedTo(kernel).fifos.audit(), addedTo(kernel).watches?.audit() ?? [])

/** From here on, changes that this Worker or page makes to files are told to those who watch. */
export function watchesFor(kernel: Kernel, files: Files): FileWatches {
  // A file call can see a terminal note before the page has made its own process.
  if (kernel.pageCore) files.lock.onDropped = kernel.mutex.onDropped
  return (addedTo(kernel).watches ??= watchesOn(kernel, files))
}

modules.kernel.push((kernel) => {
  const sockets = new Sockets(kernel)
  const fifos = new Fifos(kernel)
  known.set(kernel, { terminals: new Terminals(kernel), sockets, locks: new Locks(kernel), fifos, ...eventTables(kernel) })
  kernel.onAudit = (readers, writers) => {
    sockets.countEnds(readers, writers)
    fifos.countEnds(readers, writers)
  }
})
modules.calls.push((calls) => {
  // The file store has the same lock, so whoever changes a file looks at the notes of the page too.
  calls.files.lock.onDropped = calls.kernel.mutex.onDropped
  addTerminalCalls(calls, terminalsOf(calls.kernel))
  addEventCalls(calls, addedTo(calls.kernel))
  addSocketCalls(calls, addedTo(calls.kernel).sockets)
  addFifoCalls(calls, addedTo(calls.kernel).fifos)
  addWatchCalls(calls, watchesFor(calls.kernel, calls.files))
})
modules.imports.push((seat, guest, calls) => {
  const added = addedTo(calls.kernel)
  return { ...terminalImports(seat, guest, calls, added.terminals), ...eventImports(seat, guest, calls, added), ...socketImports(seat, guest, calls, added.sockets), ...lockImports(seat, guest, calls, added.locks), ...fifoImports(seat, guest, calls, added.fifos), ...watchImports(seat, guest, calls, added.watches!) }
})
