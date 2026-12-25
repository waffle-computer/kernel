/**
 * One Worker's kernel: the process, descriptor, pipe and file tables, and the programs themselves.
 * Every call is a function call. A program that has to wait suspends its stack, and the Worker runs
 * another one.
 */
import {
  BLOCK, type Calls, type ChildEvent, type DirEntry, type ExecRequest, type FdStat, type FileAction, FileActionKind, GONE, type PollEntry, type SignalInfo, type SpawnRequest, type Stat, type StringBlock,
} from "../../packages/waffle/kernel/core-ts/abi/calls.ts"
import { candidates, interpreterArguments, interpreterOf } from "../abi/exec-request.ts"
import { PollBit } from "../../packages/waffle/kernel/abi/poll-wire.ts"
import { clearSeat, type Entrance, jspiEntrance, jspiPlacement, type Placement } from "../../packages/waffle/kernel/core-ts/abi/placement.ts"
import {
  Access, ChildCode, EACCES, EAGAIN, EBADF, ECHILD, EEXIST, EINTR, EINVAL, EISDIR, ELOOP, ENOENT, ENOEXEC, ENOSPC, ENOSYS, ENOTDIR, ENOTTY, EPERM, EPIPE,
  ESPIPE, ESRCH, FdFlag, FT_CHAR, FT_DIR, FT_FILE, FT_SYMLINK, FT_UNKNOWN, Open, Signal, SignalMode, WaitId, WaitOption, Whence,
} from "../../packages/waffle/kernel/core-ts/abi/wire.ts"
import {
  canRead, canWrite, type ExitStatus, Life, OpenFile, Pipe, PIPE_ATOMIC, Proc, Queue, type Sink, SIGNAL_BIT, Tty,
} from "./proc.ts"
import {
  compile, forget, host, type Image, instantiate, isCaptured, makeForkable, makePlace, PAGE, type Place, Program, restore, rewind, save, type Snapshot, type Synthesize,
} from "./program.ts"
import { MemoryPool } from "./memories.ts"
import { Phase, Phases } from "./phases.ts"
import { nsOf, putNs, TIME_NOW } from "../../packages/waffle/kernel/core-ts/files/src/time.ts"
import { Inode, Kind, now, Tree } from "./tree.ts"

/** `AT_FDCWD` in Waffle's libc. */
const AT_CWD = -2
const MAX_FILES = 4096
/** How often one script may name another as its interpreter, as on Linux. */
const MAX_SCRIPTS = 5
/** How much data costs as much of a program's turn as one call. */
const BYTES_PER_CALL = 16384
const MAX_PROCESSES = 4096
/** WebKit runs no timer in a Worker while port messages keep coming, so this often a turn goes through a timer. */
const TIMER_TURN_MS = 50
const EXEC_BITS = 0o111
const UNCATCHABLE = SIGNAL_BIT[Signal.KILL]! | SIGNAL_BIT[Signal.STOP]!
const DISCARDED_BY_DEFAULT = new Set<number>([Signal.CHLD, Signal.CONT, Signal.URG, Signal.WINCH, Signal.STOP, 20, 21, Signal.TTOU])
const RLIMIT_NOFILE = 7
const RLIMIT_NPROC = 6
const UNLIMITED: readonly [number, number] = [Infinity, Infinity]
const FAULT_STATUS = 1
const encoder = new TextEncoder()

export enum Ioctl {
  TCGETS = 0x5401,
  TCSETS = 0x5402,
  TCSETSW = 0x5403,
  TCSETSF = 0x5404,
  TIOCSCTTY = 0x540e,
  TIOCGPGRP = 0x540f,
  TIOCSPGRP = 0x5410,
  TIOCGWINSZ = 0x5413,
}

export interface Options {
  /** How long a program may run before others get a turn, in milliseconds. */
  readonly sliceMs?: number
  /** The same while its parent waits to get the shared instance back. */
  readonly lentSliceMs?: number
  /** Call a plain import before the suspending one. */
  readonly gated?: boolean
  /** Run a forked child in its parent's instance until it execs, exits or waits. */
  readonly borrow?: boolean
  /** Lend cleared memories to programs instead of letting each make its own. */
  readonly pooled?: boolean
  /** How many pages a memory may have grown and still be lent again. */
  readonly sparePages?: number
  /** Start every program through one function that was made `promising` once. */
  readonly oneEntrance?: boolean
  /** Run programs on the Worker's own stack, for tests of programs that never wait. */
  readonly ownStack?: boolean
  /** Treat a fork as `vfork`: the child works in the parent's memory and nothing is copied. */
  readonly shared?: boolean
  /** Look at the clock after this many system calls, or this much data. Zero looks only at loop checks. */
  readonly meteredCalls?: number
  /** Ask for a call after a turn of the event loop. Node handles many port messages in one turn, so it needs another way. */
  readonly askTurn?: (turn: () => void) => void
  readonly synthesizer: () => Promise<Synthesize>
  readonly diagnostic?: (text: string) => void
  /** Told about every call, for debugging. */
  readonly trace?: (line: string) => void
}
const plainEntrance: Entrance = {
  start: (run) => async () => (run as () => number)(),
  dispatch: (run) => async () => (run as () => number)(),
  thread: (run, ...args) => async () => (run as (...args: readonly number[]) => number)(...args),
}
export interface Launch {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly stdin?: Uint8Array | Tty
  readonly stdout: Sink | Tty
  readonly stderr: Sink | Tty
}
export interface Counters {
  forks: number
  splits: number
  execs: number
  suspends: number
  turns: number
}

function block(strings: readonly string[]): StringBlock {
  let text = ""
  for (const string of strings) text += `${string}\0`
  return { bytes: encoder.encode(text), count: strings.length }
}
function environment(env: Readonly<Record<string, string>>): readonly string[] {
  return Object.entries(env).map(([name, value]) => `${name}=${value}`)
}

export class Kernel implements Calls<Proc> {
  readonly tree = new Tree()
  readonly counters: Counters = { forks: 0, splits: 0, execs: 0, suspends: 0, turns: 0 }
  private readonly processes = new Map<number, Proc>()
  private nextPid = 2
  private readonly init: Proc
  private readonly placement: Placement<Proc>
  private readonly calls: Calls<Proc>
  private readonly programs = new WeakMap<Uint8Array, { version: number; program: Program }>()
  private synthesizer: Promise<Synthesize> | undefined
  private readonly sliceMs: number
  private readonly lentSliceMs: number
  private readonly borrow: boolean
  readonly memories: MemoryPool
  private readonly entrance: Entrance
  /** The program whose slice is running, and when it ends. */
  private current: Proc | undefined
  /** Set while a benchmark wants to know where the time goes. */
  phases: Phases | undefined
  private sliceEnd = 0
  /** Calls and data that may still pass before the next look at the clock. */
  private credit = 0
  /** Programs that go on after a turn of the event loop. */
  private readonly nextTurn: (() => void)[] = []
  private turnStart = performance.now()
  private timerTurn = performance.now()
  private readonly turns = new MessageChannel()

  constructor(private readonly options: Options) {
    this.sliceMs = options.sliceMs ?? 4
    this.lentSliceMs = options.lentSliceMs ?? 1
    this.borrow = options.borrow ?? true
    this.memories = new MemoryPool(options.sparePages)
    this.entrance = options.ownStack ? plainEntrance : jspiEntrance(options.oneEntrance)
    this.init = new Proc(1, undefined, 1, this.tree.root)
    this.processes.set(1, this.init)
    this.calls = options.trace ? traced(this, options.trace) : this
    this.placement = jspiPlacement<Proc>(this, (p) => this.wait(p), options.gated, options.meteredCalls)
    this.turns.port1.onmessage = () => this.turn()
  }
  stop(): void {
    this.turns.port1.close()
  }

  // Scheduling

  private turn(): void {
    this.counters.turns++
    this.turnStart = performance.now()
    const due = this.nextTurn.splice(0)
    for (const resume of due) resume()
  }
  private later(resume: () => void): void {
    if (this.nextTurn.push(resume) > 1) return
    if (this.options.askTurn) {
      this.options.askTurn(() => this.turn())
      return
    }
    if (performance.now() - this.timerTurn < TIMER_TURN_MS) {
      this.turns.port2.postMessage(0)
      return
    }
    setTimeout(() => {
      this.timerTurn = performance.now()
      this.turn()
    }, 0)
  }
  private wait(p: Proc): Promise<void> {
    this.counters.suspends++
    this.current = undefined
    const { image } = p
    // After `vfork` the parent sleeps until the child is done with its memory, whatever the child waits for.
    if (image && image.lenders.length > 0 && !this.options.shared && !p.brief) this.split(image)
    p.brief = false
    return new Promise((resolve) => {
      p.resume = resolve
      if (!p.yielding) return
      p.yielding = false
      this.later(() => this.wake(p))
    })
  }
  wake(p: Proc): void {
    for (const queue of p.queues) queue.drop(p)
    p.queues.length = 0
    clearTimeout(p.timer)
    p.timer = undefined
    const { resume } = p
    if (!resume) return
    p.resume = undefined
    // Wake-ups run as microtasks, which would keep the page's messages out for as long as they last.
    if (performance.now() - this.turnStart > this.sliceMs) this.later(resume)
    else resume()
  }
  private wakeAll(queue: Queue): void {
    for (const p of queue.waiting.splice(0)) this.wake(p)
  }
  private alarm(p: Proc, deadlineMs: number): void {
    if (deadlineMs === Infinity) return
    p.timer = setTimeout(() => this.wake(p), Math.max(0, deadlineMs - performance.now()))
  }
  spent(p: Proc): boolean {
    if (this.credit > 0) return false
    this.credit = this.options.meteredCalls ?? Infinity
    return this.tick(p) === BLOCK
  }
  tick(p: Proc): number {
    if (host.calling) return 0
    if (p.life !== Life.RUNNING) return GONE
    const time = performance.now()
    if (this.current !== p) {
      this.current = p
      this.sliceEnd = time + (p.image!.lenders.length > 0 ? this.lentSliceMs : this.sliceMs)
      return 0
    }
    if (time < this.sliceEnd) return 0
    p.yielding = true
    return BLOCK
  }

  // Programs

  private program(node: Inode): Program {
    const known = this.programs.get(node.data)
    if (known && known.version === node.version) return known.program
    const program = new Program(node.size.toString(), new Queue())
    this.programs.set(node.data, { version: node.version, program })
    const bytes = node.data.subarray(0, node.size)
    compile(program, bytes, this.options.pooled ?? false, () => (this.synthesizer ??= this.options.synthesizer())).catch((error: unknown) => {
      this.options.diagnostic?.(String(error))
      program.failed = true
    }).finally(() => this.wakeAll(program.ready))
    return program
  }
  private place(program: Program): Place {
    return program.spare.pop() ?? makePlace(program, this.calls, this.placement)
  }
  /** Bind an image to a process and make its signal handlers callable. */
  private occupy(image: Image, p: Proc): void {
    const { seat } = image.place
    seat.proc = p
    p.image = image
    if (seat.dispatch) return
    const dispatch = image.exports.__waffle_signal_dispatch
    if (!dispatch) return
    const enter = this.entrance.dispatch(dispatch)
    seat.dispatch = async () => {
      const { proc } = seat
      const depth = proc.critical
      proc.critical = depth + 1
      const ran = await enter()
      proc.critical = depth
      return ran
    }
  }
  private launch(p: Proc): void {
    const program = p.next!
    p.next = undefined
    let image: Image
    try {
      image = instantiate(program, this.place(program), this.memories, this.entrance)
    } catch (error) {
      this.options.diagnostic?.(`${String(error)}\n`)
      this.finish(p, { code: 0, signal: Signal.KILL })
      return
    }
    this.phases?.mark(Phase.INSTANCE)
    p.fresh = true
    this.occupy(image, p)
    this.enter(image)
  }
  private enter(image: Image): void {
    image.start().then(
      () => this.returned(image),
      (error: unknown) => this.left(image, error),
    )
  }
  /** `_start` returned: the program ended, or it unwound for a fork. */
  private returned(image: Image): void {
    const p = image.place.seat.proc
    if (p.life === Life.RUNNING && isCaptured(image)) {
      this.forkImage(image)
      return
    }
    if (p.life === Life.RUNNING) this.finish(p, { code: 0, signal: 0 })
    this.vacate(image)
  }
  private left(image: Image, error: unknown): void {
    const p = image.place.seat.proc
    this.phases?.mark(p.next ? Phase.LEAVE : Phase.LEFT)
    if (p.life === Life.RUNNING && !p.next) this.fault(p, error)
    this.vacate(image)
  }
  private fault(p: Proc, error: unknown): void {
    this.options.diagnostic?.(`process ${p.pid}: ${String(error)}\n`)
    const overflow = error instanceof RangeError || (error as Error)?.name === "InternalError"
    this.finish(p, overflow ? { code: 0, signal: Signal.SEGV } : { code: FAULT_STATUS, signal: 0 })
  }
  /** The process left its instance. Start what it became, then give the instance back. */
  private vacate(image: Image): void {
    const { seat } = image.place
    const p = seat.proc
    clearSeat(seat)
    p.image = undefined
    if (p.life !== Life.RUNNING) this.ended(p)
    else if (p.next) this.launch(p)
    const lender = this.nextLender(image)
    if (!lender) {
      this.recycle(image)
      return
    }
    this.resume(image, lender)
  }
  private nextLender(image: Image): Snapshot | undefined {
    for (;;) {
      const lender = image.lenders.pop()
      if (!lender || lender.proc.life === Life.RUNNING) return lender
      forget(lender)
    }
  }
  private recycle(image: Image): void {
    const { place, program, exports } = image
    if (program.shape) this.memories.give(exports.memory, program.shape)
    place.seat.dispatch = undefined
    program.spare.push(place)
  }

  // Fork

  forkReserve(p: Proc): number {
    this.phases?.mark(Phase.SHELL)
    if (this.processes.size >= MAX_PROCESSES) return -EAGAIN
    makeForkable(p.image!)
    return 0
  }
  forkResume(p: Proc): number {
    this.phases?.mark(p.forkResult === 0 ? Phase.CHILD : Phase.PARENT)
    return p.forkResult
  }
  private forkImage(image: Image): void {
    this.counters.forks++
    this.phases?.mark(Phase.UNWIND)
    const parent = image.place.seat.proc
    const child = this.child(parent)
    parent.forkResult = child.pid
    const saved = save(image, parent, this.options.shared ?? false)
    if (this.borrow) {
      this.phases?.mark(Phase.COPY)
      image.lenders.push(saved)
      parent.image = undefined
      this.occupy(image, child)
      rewind(image, saved.arena)
      this.enter(image)
      return
    }
    // The child gets a second instance, and the parent goes on in its own.
    this.resume(this.second(image.program), { ...saved, proc: child })
    rewind(image, saved.arena)
    this.enter(image)
  }
  private child(parent: Proc): Proc {
    const child = new Proc(this.nextPid++, parent, parent.pgid, parent.cwd)
    this.processes.set(child.pid, child)
    parent.children.push(child)
    for (let fd = 0; fd < parent.files.length; fd++) {
      const file = parent.files[fd]
      if (file) child.install(fd, file, parent.closing[fd])
    }
    child.argv = parent.argv
    child.environ = parent.environ
    child.umask = parent.umask
    child.mask = parent.mask
    child.handled = parent.handled
    child.ignored = parent.ignored
    child.noChildWait = parent.noChildWait
    child.critical = parent.critical
    for (const [which, limit] of parent.limits) child.limits.set(which, limit)
    return child
  }
  private second(program: Program): Image {
    const image = instantiate(program, this.place(program), this.memories, this.entrance)
    makeForkable(image)
    return image
  }
  private resume(image: Image, snapshot: Snapshot): void {
    const grown = image.place.guest.bytes.length / PAGE > snapshot.pages
    // Memory cannot shrink, so a parent whose child grew it goes on in an instance of the old size.
    const home = grown ? this.second(image.program) : image
    if (grown) {
      home.lenders = image.lenders
      image.lenders = []
      this.recycle(image)
    }
    this.occupy(home, snapshot.proc)
    restore(home, snapshot)
    forget(snapshot)
    this.phases?.mark(snapshot.proc.forkResult === 0 ? Phase.COPY : Phase.RESTORE)
    this.enter(home)
  }
  /** The borrowing child has to wait, so its parent moves to an instance of its own. */
  private split(image: Image): void {
    const lender = this.nextLender(image)
    if (!lender) return
    this.counters.splits++
    const home = this.second(image.program)
    home.lenders = image.lenders
    image.lenders = []
    queueMicrotask(() => {
      if (lender.proc.life === Life.RUNNING) this.resume(home, lender)
      else this.recycle(home)
    })
  }

  // Exec and exit

  exec(p: Proc, request: ExecRequest, scripts = 0): number {
    this.phases?.mark(Phase.CHILD_WORK)
    const node = this.find(p, AT_CWD, request.executable, true)
    if (typeof node === "number") return node
    if (node.kind !== Kind.FILE || !(node.mode & EXEC_BITS)) return -EACCES
    if (!isWasm(node)) return this.script(p, node, request, scripts)
    const program = this.program(node)
    if (program.failed) return -ENOEXEC
    if (!program.module) {
      program.ready.add(p)
      return BLOCK
    }
    this.counters.execs++
    p.argv = request.argv
    p.environ = request.environ
    for (let fd = 0; fd < p.files.length; fd++) if (p.closing[fd] && p.files[fd]) this.closeFd(p, fd)
    p.handled = 0n
    p.critical = 0
    p.next = program
    this.refresh(p)
    this.phases?.mark(Phase.EXEC)
    return GONE
  }
  spawn(p: Proc, request: SpawnRequest): number {
    const path = this.locate(p, request)
    const node = this.find(p, AT_CWD, path, true)
    if (typeof node === "number") return node
    // Load the program while there is no child to undo.
    if (node.kind === Kind.FILE && isWasm(node) && !this.loaded(p, node)) return BLOCK
    const child = this.child(p)
    child.critical = 0
    let failed = 0
    for (const action of request.fileActions) failed ||= Math.min(0, this.act(child, action))
    failed ||= this.exec(child, { ...request, executable: path })
    if (failed !== GONE) {
      this.finish(child, { code: 127, signal: 0 })
      this.reap(child)
      return failed
    }
    // It runs on a stack of its own above this call, until it waits or ends.
    this.launch(child)
    return child.pid
  }
  /** The file that a request means. When none can run, the one whose error to report. */
  private locate(p: Proc, request: SpawnRequest): string {
    const paths = candidates(request)
    const runs = (path: string): boolean => {
      const node = this.find(p, AT_CWD, path, true)
      return typeof node !== "number" && node.kind === Kind.FILE && (node.mode & EXEC_BITS) !== 0
    }
    return paths.length === 1 ? paths[0]! : (paths.find(runs) ?? paths[0]!)
  }
  private act(p: Proc, action: FileAction): number {
    switch (action.kind) {
      case FileActionKind.OPEN:
        return this.openAt(p, action)
      case FileActionKind.CLOSE:
        return this.close(p, action.fd)
      case FileActionKind.DUP2:
        if (action.source === action.fd) return this.cloexec(p, action.fd, 0)
        return this.dup(p, action.source, action.fd, true, false)
      case FileActionKind.CHDIR:
        return this.chdir(p, action.path)
      default:
        return -ENOSYS
    }
  }
  /** `oflags` are libc's: the Preview 1 ones above bit 12, the access mode above those. */
  private openAt(p: Proc, { fd, path, oflags, mode }: FileAction & { kind: FileActionKind.OPEN }): number {
    const access = (oflags & LibcOpen.READ ? Access.READ : 0) | (oflags & LibcOpen.WRITE ? Access.WRITE : 0)
    const opened = this.open(p, AT_CWD, path, true, (oflags >> LibcOpen.OFLAGS_SHIFT) & 0xf, access, oflags & FdFlag.APPEND, mode)
    if (opened < 0 || opened === fd) return opened
    const moved = this.dup(p, opened, fd, true, false)
    this.closeFd(p, opened)
    return moved
  }
  /** Whether the program at `node` can start now. If not, `p` waits for it. */
  private loaded(p: Proc, node: Inode): boolean {
    const program = this.program(node)
    if (program.module || program.failed) return true
    program.ready.add(p)
    return false
  }
  private script(p: Proc, node: Inode, { executable, argv, environ }: ExecRequest, scripts: number): number {
    const names = interpreterOf(node.data.subarray(0, Math.min(node.size, 256)))
    if (!names) return -ENOEXEC
    if (scripts === MAX_SCRIPTS) return -ELOOP
    return this.exec(p, { executable: names[0]!, argv: interpreterArguments(names.concat(executable), argv), environ }, scripts + 1)
  }
  exit(p: Proc, code: number): number {
    this.phases?.mark(Phase.RUN)
    this.finish(p, { code: code & 0xff, signal: 0 })
    this.phases?.mark(Phase.EXIT)
    return GONE
  }
  private finish(p: Proc, exit: ExitStatus): void {
    if (p.life !== Life.RUNNING) return
    p.life = Life.ZOMBIE
    p.exit = exit
    for (let fd = 0; fd < p.files.length; fd++) if (p.files[fd]) this.closeFd(p, fd)
    for (const child of p.children) this.adopt(child)
    p.children.length = 0
    if (!p.image) this.ended(p)
    p.onExit?.(exit)
    this.wake(p)
  }
  /**
   * The process ended and its instance is free. Its parent learns it only now. A parent that collected a
   * child earlier could start the next one before the first one's memory came back.
   */
  private ended(p: Proc): void {
    const parent = p.parent!
    if (parent === this.init) this.reap(p)
    else this.tellParent(parent, p)
  }
  private adopt(child: Proc): void {
    child.parent = this.init
    if (child.life === Life.ZOMBIE && !child.image) this.reap(child)
    else this.init.children.push(child)
  }
  private tellParent(parent: Proc, child: Proc): void {
    if (parent.noChildWait || parent.ignored & SIGNAL_BIT[Signal.CHLD]!) this.reap(child)
    const { code, status } = outcome(child.exit)
    parent.childInfo = { pid: child.pid, code, status }
    this.send(parent, Signal.CHLD)
    this.wakeAll(parent.childEnded)
  }
  private reap(p: Proc): void {
    p.life = Life.REAPED
    this.processes.delete(p.pid)
    const siblings = p.parent!.children
    const at = siblings.indexOf(p)
    if (at >= 0) siblings.splice(at, 1)
  }
  waitid(p: Proc, idtype: number, id: number, options: number, out: ChildEvent): number {
    if (!(options & (WaitOption.EXITED | WaitOption.STOPPED | WaitOption.CONTINUED))) return -EINVAL
    let known = false
    let leaving = false
    for (const child of p.children) {
      if (idtype === WaitId.PID && child.pid !== id) continue
      if (idtype === WaitId.PGID && child.pgid !== (id || p.pgid)) continue
      known = true
      if (child.life === Life.ZOMBIE && child.image) leaving = true
      if (child.life !== Life.ZOMBIE || child.image || !(options & WaitOption.EXITED)) continue
      const { code, status } = outcome(child.exit)
      out.pid = child.pid
      out.code = code
      out.status = status
      if (!(options & WaitOption.NOWAIT)) this.reap(child)
      this.phases?.mark(Phase.WAIT)
      return 0
    }
    if (!known) return -ECHILD
    if (options & WaitOption.NOHANG) {
      out.pid = out.code = out.status = 0
      return 0
    }
    p.childEnded.add(p)
    p.brief = leaving
    return BLOCK
  }

  // Signals

  gone(p: Proc): boolean {
    return p.life !== Life.RUNNING
  }
  deliverable(p: Proc): boolean {
    return p.due && p.critical === 0
  }
  private refresh(p: Proc): void {
    p.due = (p.pending & p.handled & ~p.mask) !== 0n
  }
  private send(p: Proc, signal: number): void {
    if (p.life !== Life.RUNNING || p === this.init) return
    const bit = SIGNAL_BIT[signal]!
    if (signal === Signal.KILL) return this.finish(p, { code: 0, signal })
    const handled = (p.handled & bit) !== 0n
    const blocked = (p.mask & bit) !== 0n
    const dropped = (p.ignored & bit) !== 0n || (!handled && DISCARDED_BY_DEFAULT.has(signal))
    if (dropped && !blocked) return
    if (!handled && !blocked && p.critical === 0) return this.finish(p, { code: 0, signal })
    p.pending |= bit
    this.refresh(p)
    if (this.deliverable(p)) this.wake(p)
  }
  /** After a change of mask or disposition: end the process if a pending signal now does so. */
  private settle(p: Proc): number {
    this.refresh(p)
    const free = p.pending & ~p.mask & ~p.handled
    if (free === 0n || p.critical > 0) return 0
    for (let signal = 1; signal <= Signal.MAX; signal++) {
      const bit = SIGNAL_BIT[signal]!
      if (!(free & bit)) continue
      p.pending &= ~bit
      if (p.ignored & bit || DISCARDED_BY_DEFAULT.has(signal)) continue
      this.finish(p, { code: 0, signal })
      return GONE
    }
    return 0
  }
  signal(p: Proc, signal: number, mode: number): number {
    const bit = SIGNAL_BIT[signal]
    if (bit === undefined) return -EINVAL
    switch (mode & SignalMode.MASK) {
      case SignalMode.DEFAULT:
      case SignalMode.IGNORE:
      case SignalMode.HANDLE:
        return this.dispose(p, signal, mode)
      case SignalMode.RAISE:
        this.send(p, signal)
        return p.life === Life.RUNNING ? 0 : GONE
      case SignalMode.QUERY:
        if (p.handled & bit) return SignalMode.HANDLE
        return p.ignored & bit ? SignalMode.IGNORE : SignalMode.DEFAULT
      case SignalMode.CRITICAL_ENTER:
        p.critical++
        return 0
      case SignalMode.CRITICAL_EXIT:
      case SignalMode.CRITICAL_EXIT_DISPATCH:
        if (p.critical > 0) p.critical--
        return this.settle(p)
      case SignalMode.ABORT:
        this.finish(p, { code: 0, signal })
        return GONE
      case SignalMode.CHECK_FATAL:
        return 0
    }
    return -EINVAL
  }
  private dispose(p: Proc, signal: number, mode: number): number {
    const bit = SIGNAL_BIT[signal]!
    if (bit & UNCATCHABLE) return -EINVAL
    p.handled &= ~bit
    p.ignored &= ~bit
    if ((mode & SignalMode.MASK) === SignalMode.HANDLE) p.handled |= bit
    if ((mode & SignalMode.MASK) === SignalMode.IGNORE) p.ignored |= bit
    if (signal === Signal.CHLD) p.noChildWait = (mode & 0x200) !== 0
    return this.settle(p)
  }
  signalMask(p: Proc): bigint {
    return p.mask
  }
  setSignalMask(p: Proc, how: number, set: bigint): number {
    if (how > 2) return -EINVAL
    const next = how === 2 ? set : how === 0 ? p.mask | set : p.mask & ~set
    p.mask = next & ~UNCATCHABLE
    return this.settle(p)
  }
  suspendSignals(p: Proc, set: bigint | undefined): number {
    if (p.suspended !== undefined) return BLOCK
    p.suspended = p.mask
    if (set !== undefined) p.mask = set & ~UNCATCHABLE
    return this.settle(p) || BLOCK
  }
  endSuspend(p: Proc): number {
    p.mask = p.suspended ?? p.mask
    p.suspended = undefined
    return this.settle(p) || -EINTR
  }
  claim(p: Proc, out: SignalInfo): number {
    const free = p.pending & p.handled & ~p.mask
    if (free === 0n) return 0
    let signal = 1
    while (!(free & SIGNAL_BIT[signal]!)) signal++
    p.pending &= ~SIGNAL_BIT[signal]!
    this.refresh(p)
    out.code = out.pid = out.status = 0
    if (signal === Signal.CHLD) Object.assign(out, p.childInfo)
    return signal
  }
  kill(p: Proc, pid: number, signal: number): number {
    if (signal < 0 || signal > Signal.MAX) return -EINVAL
    const target = pid === 0 ? p : this.processes.get(pid)
    if (!target || target.life === Life.REAPED) return -ESRCH
    if (signal > 0) this.send(target, signal)
    return p.life === Life.RUNNING ? 0 : GONE
  }
  killGroup(p: Proc, pgid: number, signal: number): number {
    const group = pgid || p.pgid
    const found = this.signalGroup(group, signal)
    if (p.life !== Life.RUNNING) return GONE
    return found ? 0 : -ESRCH
  }
  private signalGroup(pgid: number, signal: number): boolean {
    let found = false
    for (const target of Array.from(this.processes.values())) {
      if (target.pgid !== pgid || target === this.init) continue
      found = true
      if (signal > 0) this.send(target, signal)
    }
    return found
  }

  // Descriptors

  private closeFd(p: Proc, fd: number): void {
    const file = p.files[fd]!
    p.files[fd] = undefined
    p.closing[fd] = false
    if (--file.refs > 0) return
    const { pipe } = file
    if (!pipe) return
    if (canRead(file) && --pipe.readers === 0) this.wakeAll(pipe.writable)
    if (canWrite(file) && --pipe.writers === 0) this.wakeAll(pipe.readable)
    if (pipe.readers === 0 && pipe.writers === 0) pipe.release()
  }
  close(p: Proc, fd: number): number {
    if (!p.files[fd]) return -EBADF
    this.closeFd(p, fd)
    return 0
  }
  read(p: Proc, fd: number, into: Uint8Array): number {
    this.credit -= 1 + into.length / BYTES_PER_CALL
    const file = p.files[fd]
    if (!file || !canRead(file) || file.pathOnly) return -EBADF
    if (file.pipe) return this.readPipe(p, file, file.pipe, into)
    if (file.tty) return this.readTty(p, file, file.tty, into)
    const { node } = file
    if (!node) return -EBADF
    switch (node.kind) {
      case Kind.FILE: {
        const n = node.readAt(file.pos, into)
        file.pos += n
        return n
      }
      case Kind.DIR:
        return -EISDIR
      case Kind.NULL:
        return 0
      case Kind.RANDOM:
        for (let at = 0; at < into.length; at += PAGE) {
          const chunk = new Uint8Array(Math.min(PAGE, into.length - at))
          into.set(crypto.getRandomValues(chunk), at)
        }
        return into.length
      default:
        into.fill(0)
        return into.length
    }
  }
  private readPipe(p: Proc, file: OpenFile, pipe: Pipe, into: Uint8Array): number {
    if (pipe.length > 0) {
      const n = pipe.take(into)
      if (pipe.writable.waiting.length > 0) this.wakeAll(pipe.writable)
      return n
    }
    if (pipe.writers === 0) return 0
    if (file.nonblocking) return -EAGAIN
    pipe.readable.add(p)
    return BLOCK
  }
  private readTty(p: Proc, file: OpenFile, tty: Tty, into: Uint8Array): number {
    if (tty.input.length > 0) {
      const bytes = tty.input.splice(0, into.length)
      into.set(bytes)
      return bytes.length
    }
    if (file.nonblocking) return -EAGAIN
    tty.readable.add(p)
    return BLOCK
  }
  write(p: Proc, fd: number, from: Uint8Array): number {
    this.credit -= 1 + from.length / BYTES_PER_CALL
    const file = p.files[fd]
    if (!file || !canWrite(file) || file.pathOnly) return -EBADF
    if (file.pipe) return this.writePipe(p, file, file.pipe, from)
    if (file.tty) file.tty.output(from.slice())
    if (file.tty) return from.length
    if (file.sink) file.sink(from.slice())
    if (file.sink) return from.length
    const node = file.node!
    if (node.kind === Kind.FULL) return -ENOSPC
    if (node.kind !== Kind.FILE) return from.length
    if (file.flags & FdFlag.APPEND) file.pos = node.size
    file.pos += node.writeAt(file.pos, from)
    return from.length
  }
  private writePipe(p: Proc, file: OpenFile, pipe: Pipe, from: Uint8Array): number {
    if (pipe.readers === 0) {
      this.send(p, Signal.PIPE)
      return p.life === Life.RUNNING ? -EPIPE : GONE
    }
    const needed = from.length <= PIPE_ATOMIC ? from.length : 1
    if (pipe.room >= needed) {
      const n = pipe.put(from)
      if (pipe.readable.waiting.length > 0) this.wakeAll(pipe.readable)
      return n
    }
    if (file.nonblocking) return -EAGAIN
    pipe.writable.add(p)
    return BLOCK
  }
  seek(p: Proc, fd: number, offset: number, whence: number): number {
    const file = p.files[fd]
    if (!file) return -EBADF
    if (!file.node) return -ESPIPE
    const base = whence === Whence.SET ? 0 : whence === Whence.CUR ? file.pos : file.node.size
    if (base + offset < 0) return -EINVAL
    file.pos = base + offset
    return file.pos
  }
  fstat(p: Proc, fd: number, out: Stat): number {
    const file = p.files[fd]
    if (!file) return -EBADF
    if (file.node) return fillStat(file.node, out)
    fillStat(this.tree.root, out)
    out.type = file.pipe ? FT_UNKNOWN : FT_CHAR
    out.fifo = file.pipe !== undefined
    out.mode = 0o600
    out.size = file.pipe?.length ?? 0
    out.ino = 1
    out.nlink = 1
    out.rdev = file.pipe ? 0 : 0x8800
    return 0
  }
  fdstat(p: Proc, fd: number, out: FdStat): number {
    // libc asks for the rights of the current directory before it opens a relative path.
    if (fd === AT_CWD) {
      out.type = FT_DIR
      out.flags = 0
      out.access = Access.READ | Access.WRITE
      return 0
    }
    const file = p.files[fd]
    if (!file) return -EBADF
    out.type = file.node ? typeOf(file.node) : file.pipe ? FT_UNKNOWN : FT_CHAR
    out.flags = file.flags
    out.access = file.access
    return 0
  }
  setFlags(p: Proc, fd: number, flags: number): number {
    const file = p.files[fd]
    if (!file) return -EBADF
    file.flags = flags
    return 0
  }
  truncate(p: Proc, fd: number, size: number): number {
    const file = p.files[fd]
    if (!file) return -EBADF
    if (!canWrite(file) || file.node?.kind !== Kind.FILE) return -EINVAL
    file.node.truncate(size)
    return 0
  }
  setTimes(p: Proc, fd: number, atime: bigint | undefined, mtime: bigint | undefined): number {
    const node = p.files[fd]?.node
    if (!node) return -EBADF
    node.ctimeMs = now()
    const msOf = (ns: bigint): number => (ns === TIME_NOW ? node.ctimeMs : Number(ns) / 1e6)
    if (atime !== undefined) node.atimeMs = msOf(atime)
    if (mtime !== undefined) node.mtimeMs = msOf(mtime)
    return 0
  }
  readdir(p: Proc, fd: number, cookie: number, out: DirEntry): number {
    const file = p.files[fd]
    if (!file) return -EBADF
    const { node } = file
    if (!node?.entries) return -ENOTDIR
    if (cookie === 0 || !file.listing) {
      const { entries } = node
      file.listing = {
        names: [".", ".."].concat(Array.from(entries.keys())),
        nodes: [node, node.parent!].concat(Array.from(entries.values())),
      }
    }
    const entry = file.listing.nodes[cookie]
    if (!entry) return 0
    out.name = file.listing.names[cookie]!
    out.ino = entry.ino
    out.type = typeOf(entry)
    out.next = cookie + 1
    return 1
  }
  preopen(p: Proc, fd: number): string | undefined {
    return p.files[fd]?.preopen ? "/" : undefined
  }
  dup(p: Proc, fd: number, target: number, exact: boolean, cloexec: boolean): number {
    const file = p.files[fd]
    if (!file) return -EBADF
    if (target < 0 || target >= MAX_FILES) return exact ? -EBADF : -EINVAL
    if (!exact) return p.install(p.freeFd(target), file, cloexec)
    if (target === fd) return -EINVAL
    file.refs++
    if (p.files[target]) this.closeFd(p, target)
    file.refs--
    return p.install(target, file, cloexec)
  }
  cloexec(p: Proc, fd: number, mode: number): number {
    if (!p.files[fd]) return -EBADF
    if (mode === 2) return p.closing[fd] ? 1 : 0
    p.closing[fd] = mode === 1
    return 0
  }
  pipe(p: Proc, flags: number): number {
    const pipe = new Pipe()
    pipe.readers = pipe.writers = 1
    const read = new OpenFile(Access.READ, 0)
    const write = new OpenFile(Access.WRITE, 0)
    read.pipe = write.pipe = pipe
    const cloexec = (flags & 1) !== 0
    const first = p.install(p.freeFd(), read, cloexec)
    return first | (p.install(p.freeFd(), write, cloexec) << 16)
  }
  ioctl(p: Proc, fd: number, request: number, arg: number, view: DataView): number {
    const file = p.files[fd]
    if (!file) return -EBADF
    const { tty } = file
    if (!tty) return -ENOTTY
    const bytes = new Uint8Array(view.buffer, arg, request === Ioctl.TIOCGWINSZ ? 8 : 0)
    switch (request) {
      case Ioctl.TCGETS:
        new Uint8Array(view.buffer, arg, tty.termios.length).set(tty.termios)
        return 0
      case Ioctl.TCSETS:
      case Ioctl.TCSETSW:
      case Ioctl.TCSETSF:
        tty.termios = new Uint8Array(view.buffer, arg, tty.termios.length).slice()
        return 0
      case Ioctl.TIOCSCTTY:
        return 0
      case Ioctl.TIOCGPGRP:
        view.setInt32(arg, tty.foreground, true)
        return 0
      case Ioctl.TIOCSPGRP:
        tty.foreground = view.getInt32(arg, true)
        return 0
      case Ioctl.TIOCGWINSZ:
        bytes.fill(0)
        view.setUint16(arg, tty.rows, true)
        view.setUint16(arg + 2, tty.columns, true)
        return 0
    }
    return -EINVAL
  }
  poll(p: Proc, entries: readonly PollEntry[], deadlineMs: number): number {
    let ready = 0
    for (const entry of entries) {
      entry.revents = this.ready(p.files[entry.fd], entry)
      if (entry.revents !== 0) ready++
    }
    if (ready > 0) return ready
    if (performance.now() >= deadlineMs) return 0
    for (const { fd, want } of entries) this.watch(p, p.files[fd]!, want)
    this.alarm(p, deadlineMs)
    return BLOCK
  }
  private ready(file: OpenFile | undefined, entry: PollEntry): number {
    if (!file) return PollBit.NVAL
    const read = entry.want & Access.READ ? PollBit.IN : 0
    const write = entry.want & Access.WRITE ? PollBit.OUT : 0
    if (file.tty) return write | (read && file.tty.input.length > 0 ? PollBit.IN : 0)
    const { pipe } = file
    if (!pipe) return read | write
    if (canRead(file)) return (pipe.length > 0 ? read : 0) | (pipe.writers === 0 ? PollBit.HUP : 0)
    return (pipe.room >= PIPE_ATOMIC ? write : 0) | (pipe.readers === 0 ? PollBit.ERR : 0)
  }
  private watch(p: Proc, file: OpenFile, want: number): void {
    if (file.tty) file.tty.readable.add(p)
    if (!file.pipe) return
    if (canRead(file)) file.pipe.readable.add(p)
    if (canWrite(file) && want) file.pipe.writable.add(p)
  }

  // Paths

  private base(p: Proc, dirfd: number, path: string): Inode | number {
    if (dirfd === AT_CWD || path.charCodeAt(0) === 47) return p.cwd
    const file = p.files[dirfd]
    if (!file) return -EBADF
    return file.node ?? -ENOTDIR
  }
  private find(p: Proc, dirfd: number, path: string, follow: boolean): Inode | number {
    const base = this.base(p, dirfd, path)
    return typeof base === "number" ? base : this.tree.walk(base, path, follow)
  }
  open(p: Proc, dirfd: number, path: string, follow: boolean, oflags: number, access: number, fdflags: number, mode: number): number {
    const base = this.base(p, dirfd, path)
    if (typeof base === "number") return base
    let node = this.tree.walk(base, path, follow && !(oflags & Open.EXCL && oflags & Open.CREAT))
    if (node === -ENOENT && oflags & Open.CREAT) node = this.createFile(p, base, path, mode)
    else if (typeof node !== "number" && oflags & Open.CREAT && oflags & Open.EXCL) return -EEXIST
    if (typeof node === "number") return node
    const pathOnly = (oflags & Open.PATH) !== 0
    if (oflags & Open.DIRECTORY && !node.entries) return -ENOTDIR
    if (node.kind === Kind.SYMLINK && !pathOnly) return -ELOOP
    if (node.entries && access & Access.WRITE) return -EISDIR
    if (oflags & Open.TRUNC && node.kind === Kind.FILE) node.truncate(0)
    const fd = p.freeFd()
    if (fd >= (p.limits.get(RLIMIT_NOFILE)?.[0] ?? MAX_FILES)) return -33
    const file = new OpenFile(access, fdflags)
    file.node = node
    file.pathOnly = pathOnly
    if (node.kind === Kind.TTY) file.tty = this.ttyOf(p)
    return p.install(fd, file, (oflags & Open.CLOEXEC) !== 0)
  }
  private ttyOf(p: Proc): Tty | undefined {
    return p.files.find((file) => file?.tty)?.tty
  }
  private createFile(p: Proc, base: Inode, path: string, mode: number): Inode | number {
    if (path.endsWith("/")) return -EISDIR
    const dir = this.tree.parentOf(base, path)
    if (typeof dir === "number") return dir
    const name = this.tree.last
    // A dangling symlink creates its target.
    const link = dir.entries!.get(name)
    if (link) return this.createFile(p, dir, link.target, mode)
    return this.tree.create(dir, name, Kind.FILE, mode & ~p.umask)
  }
  stat(p: Proc, dirfd: number, path: string, follow: boolean, out: Stat): number {
    const node = this.find(p, dirfd, path, follow)
    return typeof node === "number" ? node : fillStat(node, out)
  }
  access(p: Proc, dirfd: number, path: string, mode: number, follow: boolean): number {
    const node = this.find(p, dirfd, path, follow)
    if (typeof node === "number") return node
    return mode & 1 && !node.entries && !(node.mode & EXEC_BITS) ? -EACCES : 0
  }
  mkdir(p: Proc, dirfd: number, path: string, mode: number): number {
    const base = this.base(p, dirfd, path)
    return typeof base === "number" ? base : this.tree.mkdir(base, path, mode & ~p.umask)
  }
  rmdir(p: Proc, dirfd: number, path: string): number {
    const base = this.base(p, dirfd, path)
    return typeof base === "number" ? base : this.tree.rmdir(base, path)
  }
  unlink(p: Proc, dirfd: number, path: string): number {
    const base = this.base(p, dirfd, path)
    return typeof base === "number" ? base : this.tree.remove(base, path)
  }
  rename(p: Proc, fromFd: number, from: string, toFd: number, to: string): number {
    const fromBase = this.base(p, fromFd, from)
    if (typeof fromBase === "number") return fromBase
    const toBase = this.base(p, toFd, to)
    return typeof toBase === "number" ? toBase : this.tree.rename(fromBase, from, toBase, to)
  }
  link(p: Proc, fromFd: number, from: string, follow: boolean, toFd: number, to: string): number {
    const node = this.find(p, fromFd, from, follow)
    if (typeof node === "number") return node
    const base = this.base(p, toFd, to)
    return typeof base === "number" ? base : this.tree.hardLink(node, base, to)
  }
  symlink(p: Proc, target: string, dirfd: number, path: string): number {
    const base = this.base(p, dirfd, path)
    return typeof base === "number" ? base : this.tree.symlink(target, base, path)
  }
  readlink(p: Proc, dirfd: number, path: string): string | number {
    const node = this.find(p, dirfd, path, false)
    if (typeof node === "number") return node
    return node.kind === Kind.SYMLINK ? node.target : -EINVAL
  }
  chmod(p: Proc, dirfd: number, path: string, follow: boolean, mode: number): number {
    const node = this.find(p, dirfd, path, follow)
    if (typeof node === "number") return node
    node.mode = mode & 0o7777
    node.ctimeMs = now()
    return 0
  }
  chdir(p: Proc, path: string): number {
    const node = this.find(p, AT_CWD, path, true)
    if (typeof node === "number") return node
    if (!node.entries) return -ENOTDIR
    p.cwd = node
    return 0
  }
  getcwd(p: Proc): string | number {
    return this.tree.pathOf(p.cwd)
  }
  umask(p: Proc, mask: number): number {
    const old = p.umask
    p.umask = mask
    return old
  }

  // Identity and time

  private begun(p: Proc): void {
    if (!p.fresh) return
    p.fresh = false
    this.phases?.mark(Phase.ENTER)
  }

  argv(p: Proc): StringBlock {
    this.begun(p)
    return p.argv
  }
  environ(p: Proc): StringBlock {
    this.begun(p)
    return p.environ
  }
  pid(p: Proc): number {
    return p.pid
  }
  ppid(p: Proc): number {
    return p.parent!.pid
  }
  getpgid(p: Proc, pid: number): number {
    const target = pid === 0 ? p : this.processes.get(pid)
    return target ? target.pgid : -ESRCH
  }
  setpgid(p: Proc, pid: number, pgid: number): number {
    const target = pid === 0 ? p : this.processes.get(pid)
    if (!target || (target !== p && target.parent !== p)) return -ESRCH
    if (pgid < 0) return -EINVAL
    target.pgid = pgid || target.pid
    return 0
  }
  sleep(p: Proc, deadlineMs: number): number {
    if (performance.now() >= deadlineMs) return 0
    this.alarm(p, deadlineMs)
    return BLOCK
  }
  getLimit(p: Proc, which: number): readonly [number, number] {
    const own = p.limits.get(which)
    if (own) return own
    if (which === RLIMIT_NOFILE) return [MAX_FILES, MAX_FILES]
    return which === RLIMIT_NPROC ? [MAX_PROCESSES, MAX_PROCESSES] : UNLIMITED
  }
  setLimit(p: Proc, which: number, soft: number, hard: number): number {
    if (soft > hard) return -EINVAL
    if (hard > this.getLimit(p, which)[1]) return -EPERM
    p.limits.set(which, [soft, hard])
    return 0
  }

  // The page's side

  /** Start a program. Resolves with its exit status. */
  async run(launch: Launch): Promise<ExitStatus> {
    const p = await this.begin(launch)
    return new Promise((resolve) => {
      if (p.life !== Life.RUNNING) resolve(p.exit)
      p.onExit = resolve
    })
  }
  async begin({ argv, env, cwd, stdin, stdout, stderr }: Launch): Promise<Proc> {
    const dir = this.tree.walk(this.tree.root, cwd ?? "/", true)
    if (typeof dir === "number") throw new Error(`no directory ${cwd}`)
    const node = this.tree.walk(dir, argv[0]!, true)
    if (typeof node === "number") throw new Error(`no program ${argv[0]}`)
    const program = this.program(node)
    while (!program.module && !program.failed) await new Promise((resolve) => setTimeout(resolve, 1))
    if (program.failed) throw new Error(`cannot run ${argv[0]}`)
    const pid = this.nextPid++
    const p = new Proc(pid, this.init, pid, dir)
    this.processes.set(pid, p)
    this.init.children.push(p)
    this.stdio(p, 0, stdin)
    this.stdio(p, 1, stdout)
    this.stdio(p, 2, stderr)
    const root = new OpenFile(Access.READ, 0)
    root.node = this.tree.root
    root.preopen = true
    p.install(3, root)
    p.argv = block(argv)
    p.environ = block(environment(env))
    p.next = program
    this.turnStart = performance.now()
    this.launch(p)
    return p
  }
  private stdio(p: Proc, fd: number, end: Uint8Array | Tty | Sink | undefined): void {
    if (end instanceof Tty) {
      const file = new OpenFile(Access.READ | Access.WRITE, 0)
      file.tty = end
      if (end.foreground === 0) end.foreground = p.pgid
      p.install(fd, file)
      return
    }
    const file = new OpenFile(fd === 0 ? Access.READ : Access.WRITE, 0)
    if (typeof end === "function") file.sink = end
    else {
      const node = new Inode(end ? Kind.FILE : Kind.NULL, 0o600)
      node.data = end ?? node.data
      node.size = node.data.length
      file.node = node
    }
    p.install(fd, file)
  }
  /** Bytes typed at a terminal. */
  type(tty: Tty, bytes: Uint8Array): void {
    for (const byte of bytes) {
      if (byte === CTRL_C) this.signalGroup(tty.foreground, Signal.INT)
      else tty.input.push(byte)
    }
    if (tty.input.length > 0) this.wakeAll(tty.readable)
  }
  /** `kill` from the page. */
  killFromHost(pid: number, signal: number): boolean {
    const target = this.processes.get(pid)
    if (!target) return false
    this.send(target, signal)
    return true
  }
  /** Every live process, for a hang report. */
  describe(): string {
    return Array.from(this.processes.values(), (p) =>
      `${p.pid}<${p.parent?.pid ?? 0} ${Life[p.life]} ${p.image ? "image" : "-"} lent=${p.image?.lenders.map((l) => l.proc.pid) ?? ""} queues=${p.queues.length} waits=${p.resume !== undefined} due=${p.due} critical=${p.critical}`,
    ).join("; ")
  }
  get processCount(): number {
    return this.processes.size - 1
  }
}
const CTRL_C = 3
enum LibcOpen {
  OFLAGS_SHIFT = 12,
  READ = 0x04000000,
  WRITE = 0x10000000,
}

function traced(kernel: Kernel, trace: (line: string) => void): Calls<Proc> {
  return new Proxy(kernel, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown
      if (typeof value !== "function") return value
      return (p: Proc, ...rest: unknown[]) => {
        const result = (value as (...args: unknown[]) => unknown).call(target, p, ...rest)
        const shown = rest.map((arg) => (arg instanceof Uint8Array ? `${arg.length}b` : typeof arg === "object" ? "{}" : String(arg)))
        trace(`${p.pid} ${String(name)}(${shown.join(", ")}) = ${typeof result === "object" ? "{}" : String(result)}\n`)
        return result
      }
    },
  })
}

function outcome({ code, signal }: ExitStatus): { code: number; status: number } {
  return signal ? { code: ChildCode.KILLED, status: signal } : { code: ChildCode.EXITED, status: code }
}
function isWasm(node: Inode): boolean {
  const { data } = node
  return node.size >= 8 && data[0] === 0 && data[1] === 0x61 && data[2] === 0x73 && data[3] === 0x6d
}
function typeOf(node: Inode): number {
  switch (node.kind) {
    case Kind.FILE:
      return FT_FILE
    case Kind.DIR:
      return FT_DIR
    case Kind.SYMLINK:
      return FT_SYMLINK
    default:
      return FT_CHAR
  }
}
function fillStat(node: Inode, out: Stat): number {
  out.dev = 1
  out.ino = node.ino
  out.type = typeOf(node)
  out.fifo = false
  out.mode = node.mode
  out.nlink = node.nlink
  out.size = node.size
  // In units of 512 bytes, but a file takes whole pages.
  out.blocks = Math.ceil(node.size / 4096) * 8
  out.rdev = out.type === FT_CHAR ? 0x100 + node.kind : 0
  for (const [i, ms] of [node.atimeMs, node.mtimeMs, node.ctimeMs].entries()) putNs(out.times, i * 2, nsOf(ms))
  return 0
}
