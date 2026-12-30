import { App, APP_BASE, MAX_APPS } from "../../../tables/rows.ts"
import type { Kernel } from "./kernel.ts"
import { BLOCK_BYTES, Errno, FD_CLOEXEC, FD_FILE, FD_PREOPEN, Job, MAX_SIGNAL, NONE, P, ProcState } from "../../../tables/layout.ts"
import { Start, rowOf, appRow, rowFor, isBeginning } from "../../../tables/apps.ts"
const START_BYTES = Start.WORDS * Int32Array.BYTES_PER_ELEMENT

const STANDARD = Start.WORDS - Start.Descriptors

/** Where programs find the root directory. The page has it there too. */
const ROOT_FD = STANDARD


// Each is one update of its own

/** Sends a signal to all processes of an app, or none to see whether there are any. */
export function endApp(kernel: Kernel, app: number, signal: number): number {
  return kernel.core?.endApp(app, signal) ?? kernel.update(() => signalApp(kernel, app, signal))
}

/** How many processes of an app have not ended. Who started it is woken when the last one does. */
export function appCount(kernel: Kernel, app: number): number {
  return kernel.core?.appCount(app) ?? kernel.update(() => {
    const at = find(kernel, app)
    return at === NONE ? 0 : kernel.words[at + App.Left]!
  })
}


/** The same as part of a change of the tables. What it has changed before it refuses, that change has to take back. */
export function startLocked(kernel: Kernel, page: number, request: Uint8Array): number {
  if (request.length <= START_BYTES) return -Errno.INVAL
  const head = new Int32Array(request.slice(0, START_BYTES).buffer)
  const given = head.subarray(Start.Descriptors)
  if (given.some((fd) => fd !== NONE && kernel.file(page, fd) === NONE)) return -Errno.BADF
  const bytes = request.length - START_BYTES
  const count = Math.ceil(bytes / BLOCK_BYTES)
  // Not even empty tables have room for it, so it is no use to try again. All that is only full now says `EAGAIN` below.
  if (count > kernel.at.blocks) return -Errno.NOMEM
  const app = freeApp(kernel)
  const slot = kernel.freeSlot(true)
  if (app === NONE || slot === NONE || kernel.isAtLimit) return -Errno.AGAIN
  const terminal = head[Start.Terminal]!
  const refused = terminal === NONE ? 0 : (kernel.refusesTerminal?.(terminal) ?? -Errno.NOTTY)
  if (refused !== 0) return refused
  const block = kernel.allocate(count, slot + 1, true)
  if (block === NONE) return -Errno.AGAIN
  kernel.data(block, bytes).set(request.subarray(START_BYTES))
  // It leads a session of its own, so it gets no signals that are meant for others, and nobody has to continue it.
  const pid = kernel.claim(slot, page, 0, ProcState.Running)
  furnish(kernel, page, slot, head)
  open(kernel, app, page, slot, pid)
  if (terminal !== NONE) kernel.giveTerminal?.(slot, terminal)
  kernel.commands.born(NONE, slot)
  kernel.setJob(slot, { kind: Job.Begin, module: NONE, block, value: 0, bytes, arena: 0, from: 0 })
  kernel.place(slot)
  if (kernel.words[rowOf(slot) + P.State] === ProcState.Ready) kernel.unplaced = true
  return pid
}

/** Nobody reads the row of a new process yet, so only what is outside of it is noted for an undo. */
function furnish(kernel: Kernel, page: number, slot: number, head: Int32Array): void {
  const { words } = kernel
  const row = rowOf(slot)
  const from = rowOf(page)
  words[row + P.Uid] = head[Start.Uid]!
  words[row + P.Gid] = head[Start.Gid]!
  words[row + P.Gateway] = head[Start.Gateway]!
  words[row + P.Cwd] = words[from + P.Cwd]!
  if (words[row + P.Cwd]) kernel.addRef(words[row + P.Cwd]! - 1)
  for (let fd = 0; fd < STANDARD; fd++) give(kernel, kernel.fdWord(page, head[Start.Descriptors + fd]!) & ~FD_PREOPEN, row, fd)
  const root = kernel.fdWord(page, ROOT_FD)
  if (root & FD_PREOPEN) give(kernel, root, row, ROOT_FD)
}

function give(kernel: Kernel, word: number, row: number, fd: number): void {
  if (word === 0) return
  const { words } = kernel
  words[row + P.Fds + fd] = word & ~FD_CLOEXEC
  words[row + P.FdHigh] = fd + 1
  kernel.addRef((word & FD_FILE) - 1)
}


function freeApp(kernel: Kernel): number {
  for (let app = 0; app < MAX_APPS; app++) if (kernel.words[appRow(app) + App.First] === 0) return app
  return NONE
}

function open(kernel: Kernel, app: number, page: number, slot: number, pid: number): void {
  const at = appRow(app)
  kernel.set(at + App.First, pid)
  kernel.set(at + App.Owner, page)
  kernel.set(at + App.Left, 1)
  kernel.set(at + App.Begins, 1)
  kernel.set(rowOf(slot) + P.App, app + 1)
}

/** The row of the app with this number, or `NONE` when all of it has ended. */
function find(kernel: Kernel, app: number): number {
  if (app <= 0) return NONE
  for (let at = APP_BASE, end = appRow(MAX_APPS); at < end; at += App.WORDS) if (kernel.words[at + App.First] === app) return at
  return NONE
}

function signalApp(kernel: Kernel, app: number, signal: number): number {
  if (signal < 0 || signal > MAX_SIGNAL) return -Errno.INVAL
  const at = find(kernel, app)
  if (at === NONE) return -Errno.SRCH
  if (signal === 0) return 0
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) {
    if (rowFor(kernel, slot) !== at) continue
    kernel.sendLocked(slot, signal)
    kernel.savepoint()
  }
  return 0
}

/** `child` is a new process of `parent`. */
export function joinApp(kernel: Kernel, parent: number, child: number): void {
  const at = rowFor(kernel, parent)
  if (at === NONE) return
  kernel.set(at + App.Left, kernel.words[at + App.Left]! + 1)
  kernel.set(rowOf(child) + P.App, kernel.words[rowOf(parent) + P.App]!)
}

/** `slot` ends in this step. One that has ended and waits for its parent to ask belongs to nothing any more. */
export function leaveApp(kernel: Kernel, slot: number): void {
  const at = rowFor(kernel, slot)
  if (at === NONE) return
  const left = kernel.words[at + App.Left]! - 1
  kernel.set(rowOf(slot) + P.App, 0)
  kernel.set(at + App.Left, left)
  if (left > 0) return
  kernel.set(at + App.First, 0)
  kernel.wakes.push(rowOf(kernel.words[at + App.Owner]!) + P.Wake)
}

/** The program of `slot` runs from now on. */
export function hasBegun(kernel: Kernel, slot: number): void {
  if (!isBeginning(kernel, slot)) return
  if (!kernel.core?.hasBegun(slot)) kernel.update(() => kernel.set(rowFor(kernel, slot) + App.Begins, 0))
}
