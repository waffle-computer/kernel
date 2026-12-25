/**
 * Commands and apps that the page starts. Each is a tree: its first process, and all that this one and its children start,
 * whatever group or session they go to and whoever of them ends first. Its number is that of its first process, which
 * nobody else gets as long as one of them is left.
 *
 * As with `cgroup.kill` of Linux, a signal finds all of them under one lock, and one that is being killed has no more children.
 */
import { App, APP_BASE, MAX_APPS } from "../../terminals/kernel/rows.ts"
import type { Kernel } from "./kernel.ts"
import { BLOCK_BYTES, Errno, FD_CLOEXEC, FD_FILE, FD_PREOPEN, Job, MAX_SIGNAL, NONE, P, PROC_BASE, ProcState } from "./layout.ts"

/** What a request of `startFor` begins with, in words. All behind it is for the Worker that starts the program. */
export enum Start {
  Uid = 0,
  Gid = 1,
  /** The number of its terminal, or `NONE`. */
  Terminal = 2,
  /** Where its connections to other computers leave, see `Outside.gateway`. With 0 there are none. */
  Gateway = 3,
  /** The page's descriptors that the program gets as 0, 1 and 2, or `NONE` for one that is closed. */
  Descriptors = 4,
  WORDS = 7,
}
const START_BYTES = Start.WORDS * Int32Array.BYTES_PER_ELEMENT
const STANDARD = Start.WORDS - Start.Descriptors
/** Where programs find the root directory. The page has it there too. */
const ROOT_FD = STANDARD

const rowOf = (slot: number): number => PROC_BASE + slot * P.WORDS
const appRow = (app: number): number => APP_BASE + app * App.WORDS
/** The row of the app that `slot` belongs to, or `NONE`. */
function rowFor(kernel: Kernel, slot: number): number {
  const app = kernel.words[rowOf(slot) + P.App]! - 1
  return app === NONE ? NONE : appRow(app)
}

// Each is one update of its own

/**
 * The page's process `page` starts a program: all that it finds when it begins, in one step. Answers the number of the
 * process, which is that of its app too, or why there is no room for it. Why the program itself could not begin is in its
 * status, see `startErrnoOf`.
 */
export function startFor(kernel: Kernel, page: number, request: Uint8Array): number {
  return new Starting(kernel, page, request).begin()
}
/**
 * A program that `startFor` starts. In Rust all that it finds goes into blocks of the page's process first, and to the program from
 * there. In between somebody else can have the lock, and the page may not wait for that. `begin` throws then, and goes on from
 * there when it is called again. Whoever doesn't do that calls `giveUp`.
 */
export class Starting {
  private block = NONE
  constructor(
    private readonly kernel: Kernel,
    private readonly page: number,
    private readonly request: Uint8Array,
    /** Only for process number 1 of a system: how TypeScript starts that. */
    private readonly startFirst?: typeof startLocked,
  ) {}

  begin(): number {
    const { kernel, page, request, startFirst = startLocked } = this
    return this.beginInRust() ?? kernel.update(() => startFirst(kernel, page, request))
  }
  private beginInRust(): number | undefined {
    const { kernel, page, request, bytes } = this
    if (!kernel.core || bytes <= 0) return undefined
    const [uid, gid, terminal, gateway, ...descriptors] = new Int32Array(request.slice(0, START_BYTES).buffer) as unknown as StartWords
    // The terminals are here still.
    if (terminal !== NONE) return undefined
    if (!this.reserve()) return bytes > kernel.at.blocks * BLOCK_BYTES ? -Errno.NOMEM : -Errno.AGAIN
    const pid = kernel.core?.startFor(page, this.block, bytes, { uid, gid, terminal, gateway, descriptors, isFirst: this.startFirst !== undefined })
    if (pid === undefined || pid < 0) {
      this.giveUp()
      return pid
    }
    this.block = NONE
    if (kernel.proc(kernel.find(pid), P.State) === ProcState.Ready) kernel.demandWorker()
    return pid
  }
  private reserve(): boolean {
    const { kernel, page, request, bytes } = this
    if (this.block !== NONE) return true
    this.block = kernel.reserve(page, bytes)
    if (this.block === NONE) return false
    kernel.data(this.block, bytes).set(request.subarray(START_BYTES))
    return true
  }
  private get bytes(): number {
    return this.request.length - START_BYTES
  }
  /** Whether it has blocks that it needs only to begin. */
  get isHalfDone(): boolean {
    return this.block !== NONE
  }
  giveUp(): void {
    if (this.block === NONE) return
    this.kernel.releaseBlocks(this.block, this.bytes)
    this.block = NONE
  }
}
type StartWords = readonly [uid: number, gid: number, terminal: number, gateway: number, input: number, output: number, errors: number]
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
  const block = kernel.allocate(count, slot + 1, true)
  if (block === NONE) return -Errno.AGAIN
  kernel.data(block, bytes).set(request.subarray(START_BYTES))
  // It leads a session of its own, so it gets no signals that are meant for others, and nobody has to continue it.
  const pid = kernel.claim(slot, page, 0, ProcState.Running)
  furnish(kernel, page, slot, head)
  open(kernel, app, page, slot, pid)
  const terminal = head[Start.Terminal]!
  const refused = terminal === NONE ? 0 : (kernel.giveTerminal?.(slot, terminal) ?? -Errno.NOTTY)
  if (refused !== 0) {
    kernel.undoAll()
    return refused
  }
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

// Hooks of the kernel. The lock is held.

/** The number of the app of `slot`, or 0. */
export function appOf(kernel: Kernel, slot: number): number {
  const at = rowFor(kernel, slot)
  return at === NONE ? 0 : kernel.words[at + App.First]!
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

// The first program. Only the Worker that starts it asks and says this.

/** Whether `slot` is the first process of an app, and its program has not begun. Nobody else is in the app then. */
export function isBeginning(kernel: Kernel, slot: number): boolean {
  const at = rowFor(kernel, slot)
  return at !== NONE && kernel.words[at + App.Begins] === 1
}
/** The program of `slot` runs from now on. */
export function hasBegun(kernel: Kernel, slot: number): void {
  if (!isBeginning(kernel, slot)) return
  if (!kernel.core?.hasBegun(slot)) kernel.update(() => kernel.set(rowFor(kernel, slot) + App.Begins, 0))
}

/** Every count worked out again from the processes. */
export function auditApps(kernel: Kernel, wrong: string[]): void {
  const { words } = kernel
  const members = new Int32Array(MAX_APPS)
  for (let slot = 0; slot < kernel.at.processes; slot++) {
    const app = words[rowOf(slot) + P.App]! - 1
    if (app === NONE) continue
    const state: ProcState = words[rowOf(slot) + P.State]!
    if (state === ProcState.Running || state === ProcState.Ready) members[app]!++
    else wrong.push(`process ${slot} is over or gone and still in app ${app}`)
  }
  for (let app = 0; app < MAX_APPS; app++) {
    const left = words[appRow(app) + App.First] === 0 ? 0 : words[appRow(app) + App.Left]!
    if (left !== members[app]) wrong.push(`app ${app}: ${left} processes noted, ${members[app]} there`)
    if (words[appRow(app) + App.First] !== 0 && left === 0) wrong.push(`app ${app} has nobody left and is not free`)
  }
}
