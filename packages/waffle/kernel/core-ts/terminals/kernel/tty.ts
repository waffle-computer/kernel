/**
 * Terminals in the kernel's tables. Programs read, write and set them through calls. The page types and looks
 * without ever waiting for the lock: it leaves a note, and whoever has the lock next carries it out, which is
 * nearly always the page itself.
 */
import { CONSOLE_TERMINAL } from "../../../devices/number.ts"
import { signalGroup, isOrphaned, sessionOfGroup } from "../../combined/kernel/jobs.ts"
import { type FileType, type Kernel, MODULE_TAG, Ready } from "../../combined/kernel/kernel.ts"
import {
  Access, Errno, F, FD_CLOEXEC, FILE_ACCESS, FILE_BASE, G, Kept, LIST_WORDS, MAX_FILES, MAX_TERMINALS, NONE, P, PROC_BASE, ProcState, Signal, T, TERMINAL_BASE,
} from "../../combined/kernel/layout.ts"
import { Kind } from "./kinds.ts"
import { L, Line, NOTHING, RINGS } from "./line.ts"
import { Cc, defaultTermios, FlowCall, Flush, Ioctl, Lflag, Oflag, PtyFlag, TermiosWord } from "./termios.ts"

/**
 * Words of a terminal's row after those of its rules. Each says its value: Bun compiles one file at a time, and a member
 * without one that follows a value from another file would be undefined.
 */
export enum Y {
  /** The block of its rings. */
  Block = T.Rules + L.WORDS,
  /** The session that it controls, or 0. */
  Session = Block + 1,
  /** Who types and looks: nobody any more, the page, or a program. */
  Master = Session + 1,
  /** Open files that name it, and whether there ever was one. */
  Slaves = Master + 1,
  HadSlave = Slaves + 1,
  WidthPixels = HadSlave + 1,
  HeightPixels = WidthPixels + 1,
  /** `/dev/ptmx` hands it out locked. */
  Locked = HeightPixels + 1,
  /** The least room that a waiting writer needs, or 0. The page looks at it after it has made room. */
  Wanted = Locked + 1,
  /** What the page asks for: a size, as rows and columns plus one, or an end. */
  AskedSize = Wanted + 1,
  AskedEnd = AskedSize + 1,
  ReadWait = AskedEnd + 1,
  RoomWait = ReadWait + LIST_WORDS,
  MasterWait = RoomWait + LIST_WORDS,
  /** The user who made it. */
  Owner = MasterWait + LIST_WORDS,
  /**
   * The thread whose `write` has begun and isn't through, as a row number plus one, or 0. Others wait in `RoomWait`, or a
   * short text would land in the middle of a long one. Linux has a lock for that, `tty->atomic_write_lock`.
   */
  Writer = Owner + 1,
  /**
   * 1 when nobody will ever type, for a terminal whose output a program's starter collects. It is set in the step that makes
   * the terminal. Reads find the end of the input then, whatever the settings are, as with a pipe that nobody writes to. Linux
   * has no such thing: a terminal there has input until it hangs up, and then it is no terminal any more.
   */
  InputOver = Writer + 1,
  /**
   * The thread whose `read` has waited longest, counted the same. Others get nothing until that is over, whoever wakes first. On
   * Linux a `read` has `atomic_read_lock` for that.
   */
  Reader = InputOver + 1,
  /**
   * What its mode is, with the type of a file above the permissions. Only Rust writes and reads it. It is 0 for a terminal that was
   * made here, whose mode nobody has changed.
   */
  Mode = Reader + 1,
  END = Mode + 1,
}
if ((Y.END as number) > T.WORDS) throw new RangeError("a terminal's row is too small")
export enum Master {
  NOBODY = 0,
  PAGE = 1,
  PROGRAM = 2,
}
/** How a program's read went on so far, for reads with a time limit. */
export interface ReadState {
  /** When the limit is reached, on the clock of `performance.now()`, or Infinity. */
  until: number
  /** The arrivals that it has seen, for a limit between two bytes. */
  arrived: number
}
export const newRead = (): ReadState => ({ until: Infinity, arrived: -1 })
/**
 * What `P.TtyCall` says of a thread. A `read` that waits keeps what it has begun with until it is over, as on Linux, whatever new
 * settings say and whoever comes into the foreground: so many bytes at least, or 0 for a line, and the longest time between two of
 * them in tenths of a second.
 */
export enum TtyCall {
  NO_CALL = 0,
  WRITES = 1,
  READS = 2,
  KIND = 3,
  LEAST_SHIFT = 2,
  TENTHS_SHIFT = 10,
}
const BYTE = 0xff
const leastOf = (call: number): number => (call >> TtyCall.LEAST_SHIFT) & BYTE
const tenthsOf = (call: number): number => (call >> TtyCall.TENTHS_SHIFT) & BYTE
/** What a `read` that begins now keeps. */
function readFrom(line: Line): number {
  if (line.isLineMode) return TtyCall.READS
  const least = line.key(Cc.MIN)
  // Without a least count the time runs from the start, so any byte ends it.
  if (least === 0) return TtyCall.READS | (1 << TtyCall.LEAST_SHIFT)
  return TtyCall.READS | (least << TtyCall.LEAST_SHIFT) | (line.key(Cc.TIME) << TtyCall.TENTHS_SHIFT)
}

const PTY_FLAGS = PtyFlag.CLOEXEC | PtyFlag.NONBLOCK | PtyFlag.NOCTTY | PtyFlag.RDONLY | PtyFlag.WRONLY
const NONBLOCK = 4
/** The flags of a new open file and of its descriptor, as `posix_openpt` and `TIOCGPTPEER` ask for them. Nothing when they ask for something else. */
export function asAsked(flags: number): { readonly flags: number; readonly fdFlags: number } | undefined {
  if (flags & ~PTY_FLAGS || (flags & PtyFlag.RDONLY && flags & PtyFlag.WRONLY)) return undefined
  const read = flags & PtyFlag.WRONLY ? 0 : Access.Read
  const write = flags & PtyFlag.RDONLY ? 0 : Access.Write
  return { flags: ((read | write) << FILE_ACCESS) | (flags & PtyFlag.NONBLOCK ? NONBLOCK : 0), fdFlags: flags & PtyFlag.CLOEXEC ? FD_CLOEXEC : 0 }
}
/** Requests that only the foreground may make, besides that for another foreground. */
const CHANGES: ReadonlySet<number> = new Set([Ioctl.TCSETS, Ioctl.TCSETSW, Ioctl.TCSETSF, Ioctl.TCFLSH, Ioctl.TCSBRK, Ioctl.TCXONC])
/** So many typed bytes go through the rules before others may have the lock. */
const DRAIN_BUDGET = 512
/** A blocked writer goes on when there is this much room, so that it is not woken for each byte somebody reads. */
const WRITER_ROOM = RINGS.out / 2
const TENTH_MS = 100
const SIZE_BITS = 16
const SIZE_MASK = 0xffff
export const PTY_MAJOR = 0x8800

/** V8 and JavaScriptCore throw a `RangeError`, and Firefox an error of its own. */
const isOutOfStack = (error: unknown): boolean => /call stack|too much recursion/.test(String(error))
const rowOf = (terminal: number): number => TERMINAL_BASE + terminal * T.WORDS
const procRow = (slot: number): number => PROC_BASE + slot * P.WORDS

export class Terminals implements FileType {
  private readonly lines: (Line | undefined)[] = []
  /** The block that each of them reads, since a terminal may be another one later. */
  private readonly blocks: number[] = []
  private serving = false

  constructor(readonly kernel: Kernel) {
    kernel.types[Kind.TERMINAL] = this
    kernel.types[Kind.MASTER] = new Masters(this)
    kernel.mutex.onDropped = () => kernel.pageCore ? kernel.pageCore.afterDrop?.() : this.serveNotes()
    kernel.onRecovered = () => this.noteAll()
    kernel.onLeaderEnd = (slot) => this.leaderEnds(slot)
    kernel.refusesTerminal = (terminal) => {
      if (!this.isOpen(terminal)) return -Errno.NOTTY
      return this.get(terminal, Y.Session) === 0 ? 0 : -Errno.PERM
    }
    kernel.giveTerminal = (slot, terminal) => this.control(slot, terminal)
    kernel.onAway = (slot) => this.callLeft(slot)
  }

  // Rows

  get(terminal: number, word: number): number {
    return this.kernel.words[rowOf(terminal) + word]!
  }
  put(terminal: number, word: number, value: number): void {
    const at = rowOf(terminal) + word
    if (this.kernel.words[at] !== value) this.kernel.set(at, value)
  }
  /** Its rules, up to date. */
  line(terminal: number): Line {
    return this.rules(terminal).begin()
  }
  private rules(terminal: number): Line {
    const block = this.get(terminal, Y.Block)
    const known = this.lines[terminal]
    if (known && this.blocks[terminal] === block) return known
    const line = new Line(this.kernel, rowOf(terminal) + T.Rules, rowOf(terminal) + T.Termios, this.kernel.blockAt(block))
    line.onSignal = (signal) => void signalGroup(this.kernel, this.get(terminal, T.Foreground), signal)
    this.lines[terminal] = line
    this.blocks[terminal] = block
    return line
  }
  ownerOf(terminal: number): number {
    return this.get(terminal, Y.Owner)
  }
  /** A new terminal, or an errno. It gets the lowest free number, but none below `first`. */
  create(master: Master, rows: number, columns: number, owner = 0, first = 0): number {
    const { kernel } = this
    const { words } = kernel
    const end = master === Master.PAGE ? MAX_TERMINALS : MAX_TERMINALS - Kept.Terminals
    let terminal = this.freeTerminal(first, end)
    if (terminal === NONE) {
      // The last holder may not have served a close yet. Keep it even if the new open fails.
      this.serveAll()
      kernel.savepoint()
      terminal = this.freeTerminal(first, end)
      if (terminal === NONE) return -Errno.NOSPC
    }
    const row = rowOf(terminal)
    const block = kernel.allocate(1, MODULE_TAG + terminal, master === Master.PAGE)
    if (block === NONE) return -Errno.NOSPC
    words.fill(0, row + 1, row + T.WORDS)
    words.set(defaultTermios(), row + T.Termios)
    words[row + T.Rows] = rows
    words[row + T.Columns] = columns
    words[row + Y.Block] = block
    words[row + Y.Master] = master
    words[row + Y.Owner] = owner
    words[row + Y.Locked] = master === Master.PROGRAM ? 1 : 0
    kernel.set(row + T.State, 1)
    return terminal
  }
  private freeTerminal(first: number, end: number): number {
    for (let terminal = first; terminal < end; terminal++) {
      if (!this.kernel.words[rowOf(terminal) + T.State]) return terminal
    }
    return NONE
  }
  /**
   * One that the page holds. An unseen one shows output as it was written, and its input is over from the start.
   *
   * In a booted system no other one that is seen gets the number of the console, also when that was closed. `/dev/console` would lead
   * to it.
   */
  createForPage(rows: number, columns: number, owner: number, isUnseen: boolean): number {
    const sparesConsole = !isUnseen && this.kernel.words[G.First] !== 0
    const made = this.create(Master.PAGE, rows, columns, owner, sparesConsole ? CONSOLE_TERMINAL + 1 : 0)
    if (made < 0 || !isUnseen) return made
    this.turnOff(made, TermiosWord.OFLAG, Oflag.OPOST)
    this.turnOff(made, TermiosWord.LFLAG, Lflag.ECHO)
    this.put(made, Y.InputOver, 1)
    return made
  }
  private turnOff(terminal: number, word: TermiosWord, flag: number): void {
    this.put(terminal, T.Termios + word, this.get(terminal, T.Termios + word) & ~flag)
  }
  /** Nobody types, and nobody has it open. A `hangUp` whose signal ends the leader at once finds it free already. */
  private freeIfUnused(terminal: number): void {
    if (!this.isOpen(terminal) || this.get(terminal, Y.Master) !== Master.NOBODY || this.get(terminal, Y.Slaves) > 0) return
    this.kernel.free(this.get(terminal, Y.Block), 1)
    this.put(terminal, T.State, 0)
  }
  isOpen(terminal: number): boolean {
    return terminal >= 0 && terminal < MAX_TERMINALS && this.get(terminal, T.State) !== 0
  }
  /** Gives `slot` a descriptor for it. */
  open(slot: number, terminal: number, flags: number, fdFlags: number, takes: boolean): number {
    const { kernel } = this
    // Its name goes with the master, also when somebody still has this end open.
    if (!this.isOpen(terminal) || this.get(terminal, Y.Master) === Master.NOBODY) return -Errno.NOENT
    if (this.get(terminal, Y.Locked)) return -Errno.IO
    const file = kernel.newFile(Kind.TERMINAL as number, terminal, flags, slot)
    const fd = file === NONE ? -Errno.MFILE : kernel.bind(slot, 0, file, fdFlags)
    if (fd < 0) {
      kernel.undoAll()
      return fd
    }
    this.put(terminal, Y.Slaves, this.get(terminal, Y.Slaves) + 1)
    this.put(terminal, Y.HadSlave, 1)
    if (takes && this.get(terminal, Y.Session) === 0 && this.isLeader(slot) && !this.hasTerminal(slot)) this.control(slot, terminal)
    return fd
  }
  /** `/dev/ptmx`. Answers a descriptor. */
  openMaster(slot: number, flags: number, fdFlags: number): number {
    return this.kernel.update(() => {
      const terminal = this.create(Master.PROGRAM, 0, 0, this.kernel.proc(slot, P.Uid))
      if (terminal < 0) return terminal
      const file = this.kernel.newFile(Kind.MASTER as number, terminal, flags, slot)
      const fd = file === NONE ? -Errno.MFILE : this.kernel.bind(slot, 0, file, fdFlags)
      if (fd < 0) this.kernel.undoAll()
      return fd
    })
  }
  closed(file: number): void {
    const terminal = this.kernel.fileWord(file, F.Target)
    this.put(terminal, Y.Slaves, this.get(terminal, Y.Slaves) - 1)
    if (this.get(terminal, Y.Slaves) > 0) return
    this.kernel.wakeWaiters(rowOf(terminal) + Y.MasterWait)
    this.showPage(terminal)
    this.freeIfUnused(terminal)
  }

  // Sessions

  private isLeader(slot: number): boolean {
    return this.kernel.words[procRow(slot) + P.Session] === this.kernel.words[procRow(slot) + P.Pid]
  }
  private hasTerminal(slot: number): boolean {
    return this.kernel.words[procRow(slot) + P.Terminal]! > 0
  }
  /** Makes it the terminal of the session that `slot` leads. */
  control(slot: number, terminal: number): void {
    const row = procRow(slot)
    this.put(terminal, Y.Session, this.kernel.words[row + P.Session]!)
    this.put(terminal, T.Foreground, this.kernel.words[row + P.Group]!)
    this.kernel.set(row + P.Terminal, terminal + 1)
  }
  /** The session has no terminal any more. */
  private release(terminal: number): void {
    const { kernel } = this
    const session = this.get(terminal, Y.Session)
    this.put(terminal, Y.Session, 0)
    this.put(terminal, T.Foreground, 0)
    if (session === 0) return
    for (let slot = 0, end = kernel.procHigh; slot < end; slot++) {
      const row = procRow(slot)
      if (kernel.words[row + P.State] === ProcState.Free || kernel.words[row + P.Terminal] !== terminal + 1) continue
      kernel.set(row + P.Terminal, 0)
    }
  }
  private leaderEnds(slot: number): void {
    const held = this.kernel.words[procRow(slot) + P.Terminal]!
    if (held < 0) {
      signalGroup(this.kernel, -held, Signal.HUP, slot)
      signalGroup(this.kernel, -held, Signal.CONT, slot)
    }
    const terminal = held - 1
    if (terminal < 0 || !this.isOpen(terminal) || this.get(terminal, Y.Session) !== this.kernel.words[procRow(slot) + P.Session]) return
    const group = this.get(terminal, T.Foreground)
    this.release(terminal)
    if (group > 0) signalGroup(this.kernel, group, Signal.HUP, slot)
  }
  /** Whoever types has gone. */
  hangUp(terminal: number): void {
    const { kernel } = this
    this.line(terminal).close()
    this.put(terminal, Y.Master, Master.NOBODY)
    const leader = kernel.find(this.get(terminal, Y.Session))
    const group = this.get(terminal, T.Foreground)
    this.release(terminal)
    kernel.wakeWaiters(rowOf(terminal) + Y.ReadWait)
    kernel.wakeWaiters(rowOf(terminal) + Y.RoomWait)
    this.freeIfUnused(terminal)
    if (leader === NONE) return
    // The group in the foreground hears of it when the leader ends. Until then the leader's row keeps it, below zero.
    kernel.set(procRow(leader) + P.Terminal, -group)
    // These come last. The leader may end right here, and take its last side of this terminal with it.
    kernel.sendLocked(leader, Signal.HUP)
    kernel.sendLocked(leader, Signal.CONT)
  }

  /**
   * Whether a program in the background may go on. Zero says yes, `WOULD_BLOCK` that a signal has been sent and
   * the call is made again when the program goes on.
   */
  private background(slot: number, terminal: number, signal: Signal, whenDeaf: number): number {
    const { kernel } = this
    const { words } = kernel
    const row = procRow(kernel.homeOf(slot))
    const group = words[row + P.Group]!
    const foreground = this.get(terminal, T.Foreground)
    if (words[row + P.Terminal] !== terminal + 1 || foreground === 0 || group === foreground) return 0
    if ((words[row + P.Ignored]! | words[procRow(slot) + P.Blocked]!) & (1 << signal)) return whenDeaf
    if (isOrphaned(kernel, group, words[row + P.Session]!, NONE)) return -Errno.IO
    const blocked = kernel.block(slot)
    signalGroup(kernel, group, signal)
    return blocked
  }
  private mayChange(slot: number, terminal: number): number {
    return this.background(slot, terminal, Signal.TTOU, 0)
  }

  // Calls of programs. Each is one update.

  read(slot: number, file: number, nonblocking: boolean, into: Uint8Array, state: ReadState): number {
    return this.kernel.update(() => {
      const terminal = this.kernel.fileWord(file, F.Target)
      const begun = this.readOf(slot)
      const count = this.get(terminal, Y.Master) === Master.NOBODY ? this.readHungUp(slot, terminal, into, begun !== 0) : this.readOn(slot, terminal, begun, nonblocking, into, state)
      if (count !== NOTHING) return this.endRead(slot, terminal, count)
      if (nonblocking) return this.endRead(slot, terminal, -Errno.AGAIN)
      if (this.get(terminal, Y.Reader) === 0) this.put(terminal, Y.Reader, slot + 1)
      return this.kernel.waitOn(slot, rowOf(terminal) + Y.ReadWait)
    })
  }
  private readOn(slot: number, terminal: number, begun: number, nonblocking: boolean, into: Uint8Array, state: ReadState): number {
    // Woken all the same, it must not get before the others again.
    if (begun === 0 && this.kernel.isStopped(slot)) return this.kernel.block(slot)
    const held = begun === 0 ? this.background(slot, terminal, Signal.TTIN, -Errno.IO) : 0
    if (held !== 0) return held
    const line = this.line(terminal)
    const read = begun || readFrom(line)
    if (begun === 0 && !line.isLineMode && line.key(Cc.MIN) === 0) state.until = performance.now() + line.key(Cc.TIME) * TENTH_MS
    const isOver = performance.now() >= state.until || this.get(terminal, Y.InputOver) !== 0
    const count = this.isFirst(slot, terminal) ? line.read(into, nonblocking || isOver ? 1 : leastOf(read)) : NOTHING
    if (count !== NOTHING) {
      this.goOn(terminal)
      return count
    }
    if (isOver) return 0
    if (nonblocking) return NOTHING
    if (read !== begun) this.kernel.set(procRow(slot) + P.TtyCall, read)
    if (tenthsOf(read) > 0) this.setLimit(line, state, tenthsOf(read))
    return NOTHING
  }
  private callOf(slot: number): TtyCall {
    return this.kernel.proc(slot, P.TtyCall)
  }
  /** What a `read` of this thread has begun with, or 0. A process that was stopped begins it anew. */
  private readOf(slot: number): number {
    const call = this.kernel.proc(slot, P.TtyCall)
    return (call & TtyCall.KIND) === (TtyCall.READS as number) ? call : 0
  }
  private endRead(slot: number, terminal: number, result: number): number {
    if (this.readOf(slot) === 0) return result
    this.kernel.set(procRow(slot) + P.TtyCall, TtyCall.NO_CALL)
    if (this.get(terminal, Y.Reader) !== slot + 1) return result
    this.put(terminal, Y.Reader, 0)
    // Of what is left after some bytes, `goOn` has told the others.
    if (result <= 0) this.kernel.wakeWaiters(rowOf(terminal) + Y.ReadWait)
    return result
  }
  /** Its `read` is over without an answer, or a handler runs in the middle of it. */
  forgetRead(slot: number): void {
    if (this.readOf(slot) !== 0) this.kernel.update(() => this.callLeft(slot))
  }
  /** Whether nobody else has waited longer. */
  private isFirst(slot: number, terminal: number): boolean {
    const reader = this.get(terminal, Y.Reader)
    return reader === 0 || reader === slot + 1
  }
  /** A read that was waiting gets what there is, or an error. A new one gets the end of the file. */
  private readHungUp(slot: number, terminal: number, into: Uint8Array, waits: boolean): number {
    if (!waits) return 0
    const count = this.isFirst(slot, terminal) ? this.line(terminal).read(into, 1) : NOTHING
    return count === NOTHING ? -Errno.IO : count
  }
  /** The time runs only between bytes, and each begins it anew. */
  private setLimit(line: Line, state: ReadState, tenths: number): void {
    const { arrived } = line
    if (line.readable === 0) state.until = Infinity
    else if (state.arrived !== arrived) state.until = performance.now() + tenths * TENTH_MS
    state.arrived = arrived
  }
  /** One step of a program's `write`. Until its last one, nobody else can write there. `goesOn` says that `from` isn't all of it. */
  write(slot: number, file: number, nonblocking: boolean, from: Uint8Array, goesOn: boolean): number {
    return this.kernel.update(() => {
      const { kernel } = this
      const terminal = kernel.fileWord(file, F.Target)
      if (this.get(terminal, Y.Master) === Master.NOBODY) return -Errno.IO
      // Another one may have its turn meanwhile, so this one must not begin again before it goes on.
      if (kernel.isStopped(slot)) return kernel.block(slot)
      const row = rowOf(terminal)
      if (kernel.words[row + T.Termios + TermiosWord.LFLAG]! & Lflag.TOSTOP) {
        const held = this.background(slot, terminal, Signal.TTOU, 0)
        if (held !== 0) return held
      }
      if (from.length === 0) return 0
      const writer = this.get(terminal, Y.Writer)
      if (writer !== 0 && writer !== slot + 1) return nonblocking ? -Errno.AGAIN : kernel.waitOn(slot, row + Y.RoomWait)
      const count = this.line(terminal).write(from) || (nonblocking ? 0 : this.writeLate(terminal, from, Math.min(from.length * 2, WRITER_ROOM)))
      if (count === from.length && !goesOn) this.giveTurn(slot, terminal)
      else if (writer === 0 && (count > 0 || !nonblocking)) this.takeTurn(slot, terminal)
      if (count > 0) {
        this.show(terminal)
        return count
      }
      return nonblocking ? -Errno.AGAIN : kernel.waitOn(slot, row + Y.RoomWait)
    })
  }
  /** Whether a `write` of this thread is not through. Only the thread itself may ask without the lock. */
  isWriting(slot: number, terminal: number): boolean {
    return this.get(terminal, Y.Writer) === slot + 1
  }
  /** Its `write` ends here, with whatever it has written. */
  endWrite(slot: number, terminal: number): void {
    this.kernel.update(() => {
      if (this.isWriting(slot, terminal)) this.giveTurn(slot, terminal)
    })
  }
  /** The row of the thread says so too. Then nobody has to look at every terminal when a thread ends. */
  private takeTurn(slot: number, terminal: number): void {
    this.put(terminal, Y.Writer, slot + 1)
    this.kernel.set(procRow(slot) + P.TtyCall, TtyCall.WRITES)
  }
  private giveTurn(slot: number, terminal: number): void {
    this.passOn(terminal)
    if (this.callOf(slot) !== TtyCall.NO_CALL) this.kernel.set(procRow(slot) + P.TtyCall, TtyCall.NO_CALL)
  }
  /** The thread doesn't go on with its call: it has left, or its process is stopped. On Linux that ends the `write` too, and a `read` begins anew. */
  private callLeft(slot: number): void {
    if (this.callOf(slot) === TtyCall.NO_CALL) return
    this.kernel.set(procRow(slot) + P.TtyCall, TtyCall.NO_CALL)
    for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
      if (this.isWriting(slot, terminal)) this.passOn(terminal)
      if (this.get(terminal, Y.Reader) !== slot + 1) continue
      // There may be something to read that the others had to leave.
      this.put(terminal, Y.Reader, 0)
      this.kernel.wakeWaiters(rowOf(terminal) + Y.ReadWait)
    }
  }
  private passOn(terminal: number): void {
    if (this.get(terminal, Y.Writer) === 0) return
    this.put(terminal, Y.Writer, 0)
    this.kernel.wakeWaiters(rowOf(terminal) + Y.RoomWait)
  }
  /** The page makes room without the lock, so say that somebody waits, and then look again. */
  private writeLate(terminal: number, from: Uint8Array, room: number): number {
    this.want(terminal, room)
    return this.line(terminal).write(from)
  }
  private want(terminal: number, room: number): void {
    const at = rowOf(terminal) + Y.Wanted
    const wanted = this.kernel.words[at]!
    const least = wanted === 0 ? room : Math.min(wanted, room)
    this.kernel.set(at, least)
    Atomics.store(this.kernel.words, at, least)
  }
  readiness(file: number, want: number): number {
    const terminal = this.kernel.fileWord(file, F.Target)
    const [read, write] = [want & Access.Read ? Ready.In : 0, want & Access.Write ? Ready.Out : 0]
    if (this.get(terminal, Y.Master) === Master.NOBODY) return read | write | Ready.Hup | Ready.Err
    const line = this.line(terminal)
    return (line.hasInput || this.get(terminal, Y.InputOver) ? read : 0) | (this.takesMore(terminal, line) ? write : 0)
  }
  /** As on Linux, nobody can write while somebody else does, whatever room there is. */
  private takesMore(terminal: number, line: Line): boolean {
    return line.canWrite && this.get(terminal, Y.Writer) === 0
  }
  watch(file: number, want: number, on: (list: number) => void): void {
    const terminal = this.kernel.fileWord(file, F.Target)
    const row = rowOf(terminal)
    on(row + Y.ReadWait)
    if (!(want & Access.Write)) return
    this.want(terminal, 2)
    on(row + Y.RoomWait)
    // The page may have made room before it could see the wish. Whoever waits then looks again at once.
    if (this.takesMore(terminal, this.line(terminal))) this.kernel.wakeWaiters(row + Y.RoomWait)
  }

  // After a change

  /** Input was read or thrown away, or output was. More typed bytes may fit now. */
  goOn(terminal: number): void {
    const line = this.line(terminal)
    const { arrived } = line
    if (!this.takesKeys(terminal, line)) this.note(terminal)
    if (line.arrived !== arrived || line.hasInput) this.kernel.wakeWaiters(rowOf(terminal) + Y.ReadWait)
    if (this.get(terminal, Y.Master) === Master.PROGRAM) this.kernel.wakeWaiters(rowOf(terminal) + Y.MasterWait)
    this.show(terminal)
  }
  /** The rules take typed keys. Answers whether that is all for now. A page that had more than there was room for goes on typing. */
  private takesKeys(terminal: number, line: Line): boolean {
    if (line.waiting === 0) return true
    const { words } = this.kernel
    const row = rowOf(terminal) + T.Rules
    const tail = words[row + L.RawTail]!
    const isDone = line.drain(DRAIN_BUDGET)
    const isFull = ((Atomics.load(words, row + L.RawHead) - tail) | 0) >= RINGS.raw
    if (isFull && words[row + L.RawTail] !== tail) this.showPage(terminal)
    return isDone
  }
  /** Tells whoever looks that there is output, and writers that there is room. */
  private show(terminal: number): void {
    const row = rowOf(terminal)
    const line = this.line(terminal)
    const wanted = this.get(terminal, Y.Wanted)
    if (wanted > 0 && line.room >= wanted && !line.isStopped) {
      this.put(terminal, Y.Wanted, 0)
      this.kernel.wakeWaiters(row + Y.RoomWait)
    }
    if (line.isEmpty) return
    this.kernel.wakeWaiters(row + Y.MasterWait)
    this.showPage(terminal)
  }
  private showPage(terminal: number): void {
    if (this.get(terminal, Y.Master) !== Master.PAGE) return
    const bit = 1 << terminal
    if (Atomics.or(this.kernel.words, G.Screens, bit) & bit) return
    this.kernel.wakes.push(G.ScreenWake)
  }

  // Notes

  /** Whoever has the lock next looks at this terminal. */
  note(terminal: number): void {
    Atomics.or(this.kernel.words, G.Notes, 1 << terminal)
  }
  private noteAll(): void {
    for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) if (this.isOpen(terminal)) this.note(terminal)
  }
  /**
   * Carries out the notes if the lock is free. If it isn't, its holder does it after letting go: the note was there
   * before we tried, and the holder looks after its unlock.
   */
  serveNotes(): void {
    if (this.serving) return
    this.serving = true
    try {
      while (Atomics.load(this.kernel.words, G.Notes) !== 0 && this.kernel.tryUpdate(() => this.serveAll()));
    } catch (error) {
      // The call before this one is over, and must not fail because its program's stack has no room for more.
      // The note is back, and the next one does it, at the latest the page.
      if (!isOutOfStack(error)) throw error
    } finally {
      this.serving = false
    }
  }
  private serveAll(): void {
    const notes = Atomics.exchange(this.kernel.words, G.Notes, 0)
    try {
      for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) if (notes & (1 << terminal) && this.isOpen(terminal)) this.serve(terminal)
    } catch (error) {
      Atomics.or(this.kernel.words, G.Notes, notes)
      throw error
    }
  }
  private serve(terminal: number): void {
    const row = rowOf(terminal)
    const size = Atomics.load(this.kernel.words, row + Y.AskedSize)
    if (size !== 0) {
      this.resize(terminal, size >>> SIZE_BITS, (size & SIZE_MASK) - 1, 0, 0)
      // Only a size that is noted for good is forgotten. Whoever ends before that leaves it to the next one.
      this.kernel.savepoint()
      Atomics.compareExchange(this.kernel.words, row + Y.AskedSize, size, 0)
    }
    // A Worker may have ended after its output counted and before that could be read, see `Line.save`.
    this.line(terminal).save()
    this.goOn(terminal)
    if (Atomics.load(this.kernel.words, row + Y.AskedEnd) && this.get(terminal, Y.Master) !== Master.NOBODY) this.hangUp(terminal)
  }
  resize(terminal: number, rows: number, columns: number, width: number, height: number): void {
    const { words } = this.kernel
    const row = rowOf(terminal)
    const isSame = words[row + T.Rows] === rows && words[row + T.Columns] === columns && words[row + Y.WidthPixels] === width && words[row + Y.HeightPixels] === height
    if (isSame) return
    this.put(terminal, T.Rows, rows)
    this.put(terminal, T.Columns, columns)
    this.put(terminal, Y.WidthPixels, width)
    this.put(terminal, Y.HeightPixels, height)
    if (this.get(terminal, T.Foreground) > 0) signalGroup(this.kernel, this.get(terminal, T.Foreground), Signal.WINCH)
  }

  // The page's side. It holds no lock here.

  /** Answers how many bytes there was room for. */
  type(terminal: number, bytes: Uint8Array): number {
    const count = this.unlocked(terminal).type(bytes)
    if (count > 0) this.leave(terminal)
    return count
  }
  /** Copies output that was shown. Zero says that there is none now. */
  look(terminal: number, into: Uint8Array): number {
    const line = this.unlocked(terminal)
    const count = line.takeOutput(into)
    const { words } = this.kernel
    const row = rowOf(terminal)
    // Room for whoever waits to print, or for the echo of keys that are not through yet.
    if (count > 0 && (Atomics.load(words, row + Y.Wanted) !== 0 || Atomics.load(words, row + T.Rules + L.RawTail) !== Atomics.load(words, row + T.Rules + L.RawHead))) this.leave(terminal)
    return count
  }
  askSize(terminal: number, rows: number, columns: number): void {
    Atomics.store(this.kernel.words, rowOf(terminal) + Y.AskedSize, (rows << SIZE_BITS) | (columns + 1))
    this.leave(terminal)
  }
  askEnd(terminal: number): void {
    Atomics.store(this.kernel.words, rowOf(terminal) + Y.AskedEnd, 1)
    this.leave(terminal)
  }
  /** Whether a program has had it open and none has now. */
  isLeft(terminal: number): boolean {
    return Atomics.load(this.kernel.words, rowOf(terminal) + Y.HadSlave) !== 0 && Atomics.load(this.kernel.words, rowOf(terminal) + Y.Slaves) === 0
  }
  private unlocked(terminal: number): Line {
    return this.rules(terminal)
  }
  private leave(terminal: number): void {
    this.note(terminal)
    this.serveNotes()
  }

  // Settings

  /** What `ioctl` does. `view` is the program's memory. */
  ioctl(slot: number, file: number, request: number, arg: number, view: DataView): number {
    return this.kernel.update(() => {
      const terminal = this.kernel.fileWord(file, F.Target)
      const isMaster = (this.kernel.fileWord(file, F.Kind) as number) === Kind.MASTER
      if (!isMaster && this.get(terminal, Y.Master) === Master.NOBODY) return request === Ioctl.TIOCSPGRP ? -Errno.NOTTY : -Errno.IO
      return isMaster ? this.masterIoctl(slot, terminal, request, arg, view) : this.slaveIoctl(slot, terminal, request, arg, view)
    })
  }
  private masterIoctl(slot: number, terminal: number, request: number, arg: number, view: DataView): number {
    switch (request) {
      case Ioctl.TIOCGPTN:
        view.setInt32(arg, terminal, true)
        return 0
      case Ioctl.TIOCSPTLCK:
        this.put(terminal, Y.Locked, view.getInt32(arg, true) ? 1 : 0)
        return 0
      case Ioctl.TIOCGPTLCK:
        view.setInt32(arg, this.get(terminal, Y.Locked), true)
        return 0
      case Ioctl.TIOCGPTPEER:
        return this.openPeer(this.kernel.homeOf(slot), terminal, arg)
      case Ioctl.TIOCGPGRP:
        view.setInt32(arg, this.get(terminal, T.Foreground), true)
        return 0
      case Ioctl.TIOCGSID:
        if (this.get(terminal, Y.Session) === 0) return -Errno.NOTTY
        view.setInt32(arg, this.get(terminal, Y.Session), true)
        return 0
      case Ioctl.FIONREAD:
        view.setInt32(arg, this.line(terminal).visible, true)
        return 0
      // It would be about what is typed, and that never stops here.
      case Ioctl.TCXONC:
        return arg >= FlowCall.STOP && arg <= FlowCall.SEND_START ? 0 : -Errno.INVAL
    }
    return this.settings(slot, terminal, request, arg, view)
  }
  openPeer(slot: number, terminal: number, flags: number): number {
    const how = asAsked(flags)
    return how ? this.open(slot, terminal, how.flags, how.fdFlags, !(flags & PtyFlag.NOCTTY)) : -Errno.INVAL
  }
  private slaveIoctl(slot: number, terminal: number, request: number, arg: number, view: DataView): number {
    const home = this.kernel.homeOf(slot)
    const isOwn = this.kernel.words[procRow(home) + P.Terminal] === terminal + 1
    switch (request) {
      case Ioctl.TIOCGPGRP:
        if (!isOwn) return -Errno.NOTTY
        view.setInt32(arg, this.get(terminal, T.Foreground), true)
        return 0
      case Ioctl.TIOCGSID:
        if (!isOwn) return -Errno.NOTTY
        view.setInt32(arg, this.get(terminal, Y.Session), true)
        return 0
      case Ioctl.TIOCSPGRP:
        return isOwn ? this.setForeground(slot, terminal, view, arg) : -Errno.NOTTY
      case Ioctl.TIOCSCTTY:
        return this.takeControl(home, terminal, isOwn)
      case Ioctl.TIOCNOTTY:
        return isOwn ? this.giveUp(home, terminal) : -Errno.NOTTY
      case Ioctl.FIONREAD:
        view.setInt32(arg, this.line(terminal).readable, true)
        return 0
    }
    return this.settings(slot, terminal, request, arg, view)
  }
  private setForeground(slot: number, terminal: number, view: DataView, arg: number): number {
    const held = this.mayChange(slot, terminal)
    // Nobody looks after the caller's group, and for that Linux has another error here than for all other requests.
    if (held !== 0) return held === -Errno.IO ? -Errno.NOTTY : held
    const group = view.getInt32(arg, true)
    if (group < 0) return -Errno.INVAL
    const session = sessionOfGroup(this.kernel, group)
    if (session === 0) return -Errno.SRCH
    if (session !== this.kernel.proc(this.kernel.homeOf(slot), P.Session)) return -Errno.PERM
    this.put(terminal, T.Foreground, group)
    // Somebody may have been waiting for a line that is theirs only now, or no longer.
    this.kernel.wakeWaiters(rowOf(terminal) + Y.ReadWait)
    return 0
  }
  private takeControl(slot: number, terminal: number, isOwn: boolean): number {
    if (isOwn && this.isLeader(slot)) return 0
    if (!this.isLeader(slot) || this.hasTerminal(slot) || this.get(terminal, Y.Session) !== 0) return -Errno.PERM
    this.control(slot, terminal)
    return 0
  }
  private giveUp(slot: number, terminal: number): number {
    if (!this.isLeader(slot)) {
      this.kernel.set(procRow(slot) + P.Terminal, 0)
      return 0
    }
    const group = this.get(terminal, T.Foreground)
    this.release(terminal)
    if (group > 0) {
      signalGroup(this.kernel, group, Signal.HUP)
      signalGroup(this.kernel, group, Signal.CONT)
    }
    return 0
  }
  /** Requests that both sides serve. */
  private settings(slot: number, terminal: number, request: number, arg: number, view: DataView): number {
    const { words } = this.kernel
    const row = rowOf(terminal)
    switch (request) {
      case Ioctl.TCGETS:
        for (let i = 0; i < TermiosWord.WORDS; i++) view.setInt32(arg + i * 4, words[row + T.Termios + i]!, true)
        return 0
      case Ioctl.TIOCGWINSZ:
        view.setUint16(arg, words[row + T.Rows]!, true)
        view.setUint16(arg + 2, words[row + T.Columns]!, true)
        view.setUint16(arg + 4, words[row + Y.WidthPixels]!, true)
        view.setUint16(arg + 6, words[row + Y.HeightPixels]!, true)
        return 0
      case Ioctl.TIOCSWINSZ:
        this.resize(terminal, view.getUint16(arg, true), view.getUint16(arg + 2, true), view.getUint16(arg + 4, true), view.getUint16(arg + 6, true))
        return 0
    }
    if (!CHANGES.has(request)) return -Errno.NOTTY
    const held = this.mayChange(slot, terminal)
    if (held !== 0) return held
    switch (request) {
      case Ioctl.TCSETS:
      case Ioctl.TCSETSW:
      case Ioctl.TCSETSF:
        return this.setTermios(slot, terminal, request, Int32Array.from({ length: TermiosWord.WORDS }, (_, i) => view.getInt32(arg + i * 4, true)))
      case Ioctl.TCFLSH:
        if (arg < Flush.INPUT || arg > Flush.BOTH) return -Errno.INVAL
        this.flush(terminal, arg)
        this.goOn(terminal)
        return 0
      case Ioctl.TCSBRK:
        // Output counts as sent once it is in the ring, as for every pseudo-terminal on Linux.
        return 0
      case Ioctl.TCXONC:
        return this.changeFlow(slot, terminal, arg)
    }
    return -Errno.NOTTY
  }
  /** A `write` that has begun goes on with the settings that it began with, so whoever waits for output waits for the end of that. */
  private afterWriter(slot: number, terminal: number): number {
    const isFree = this.get(terminal, Y.Writer) === 0 || this.isWriting(slot, terminal)
    return isFree ? 0 : this.kernel.waitOn(slot, rowOf(terminal) + Y.RoomWait)
  }
  /** `tcflow`. */
  private changeFlow(slot: number, terminal: number, call: number): number {
    if (call < FlowCall.STOP || call > FlowCall.SEND_START) return -Errno.INVAL
    const sends = call === FlowCall.SEND_STOP || call === FlowCall.SEND_START
    const held = sends ? this.afterWriter(slot, terminal) : 0
    if (held !== 0) return held
    const line = this.line(terminal)
    if (call === FlowCall.STOP) line.hold()
    else if (call === FlowCall.START) line.letGo()
    else line.send(call === FlowCall.SEND_STOP ? Cc.STOP : Cc.START)
    this.goOn(terminal)
    return 0
  }
  private setTermios(slot: number, terminal: number, request: number, next: Int32Array): number {
    const held = request === Ioctl.TCSETS ? 0 : this.afterWriter(slot, terminal)
    if (held !== 0) return held
    if (request === Ioctl.TCSETSF) this.flush(terminal, Flush.INPUT)
    this.line(terminal).setTermios(next)
    this.goOn(terminal)
    return 0
  }
  /** Keys that were typed before have their effect first, because one of them may be a Ctrl-C. Those that no rule has seen by then stay. */
  private flush(terminal: number, what: Flush): void {
    if (what !== Flush.OUTPUT) this.takesKeys(terminal, this.line(terminal))
    this.line(terminal).flush(what)
  }

  /** What is wrong with the rows, for tests. The lock is held or nothing runs. */
  audit(): string[] {
    const { words } = this.kernel
    const wrong: string[] = []
    const open = new Int32Array(MAX_TERMINALS)
    for (let row = FILE_BASE; row < FILE_BASE + MAX_FILES * F.WORDS; row += F.WORDS) if (words[row + F.Kind] === (Kind.TERMINAL as number)) open[words[row + F.Target]!]!++
    for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
      if (!this.isOpen(terminal)) {
        if (open[terminal]) wrong.push(`terminal ${terminal} is free, but ${open[terminal]} files name it`)
        continue
      }
      if (this.get(terminal, Y.Slaves) !== open[terminal]) wrong.push(`terminal ${terminal}: ${this.get(terminal, Y.Slaves)} files noted, ${open[terminal]} open`)
      const writer = this.get(terminal, Y.Writer) - 1
      if (writer >= 0 && (words[procRow(writer) + P.State] !== ProcState.Running || this.kernel.isStopped(writer))) wrong.push(`terminal ${terminal}: row ${writer} holds up all others who write`)
      if (writer >= 0 && this.callOf(writer) !== TtyCall.WRITES) wrong.push(`terminal ${terminal}: row ${writer} doesn't say that it writes`)
      const reader = this.get(terminal, Y.Reader) - 1
      if (reader >= 0 && (words[procRow(reader) + P.State] !== ProcState.Running || this.kernel.isStopped(reader))) wrong.push(`terminal ${terminal}: row ${reader} holds up all others who read`)
      if (reader >= 0 && this.readOf(reader) === 0) wrong.push(`terminal ${terminal}: row ${reader} doesn't say that it reads`)
      const line = this.line(terminal)
      if (line.waiting < 0 || line.visible < 0 || line.room < 0 || line.readable < 0) wrong.push(`terminal ${terminal}: waiting ${line.waiting}, visible ${line.visible}, room ${line.room}, readable ${line.readable}`)
    }
    return wrong
  }
}

/** The side that types and looks, when a program has it. */
class Masters implements FileType {
  constructor(private readonly terminals: Terminals) {}
  readiness(file: number, want: number): number {
    const { terminals } = this
    const terminal = terminals.kernel.fileWord(file, F.Target)
    const line = terminals.line(terminal)
    const read = want & Access.Read && line.visible > 0 ? Ready.In : 0
    const write = want & Access.Write && line.waiting < RINGS.raw ? Ready.Out : 0
    return read | write | (terminals.isLeft(terminal) ? Ready.Hup : 0)
  }
  watch(file: number, _want: number, on: (list: number) => void): void {
    on(rowOf(this.terminals.kernel.fileWord(file, F.Target)) + Y.MasterWait)
  }
  closed(file: number): void {
    this.terminals.hangUp(this.terminals.kernel.fileWord(file, F.Target))
  }
}
/** A program that has the other side reads what was printed. */
export function readMaster(terminals: Terminals, slot: number, file: number, nonblocking: boolean, into: Uint8Array): number {
  const { kernel } = terminals
  return kernel.update(() => {
    const terminal = kernel.fileWord(file, F.Target)
    const count = terminals.line(terminal).takeOutput(into)
    if (count > 0 || into.length === 0) {
      terminals.goOn(terminal)
      return count
    }
    if (terminals.isLeft(terminal)) return -Errno.IO
    return nonblocking ? -Errno.AGAIN : kernel.waitOn(slot, rowOf(terminal) + Y.MasterWait)
  })
}
/** And types. */
export function writeMaster(terminals: Terminals, slot: number, file: number, nonblocking: boolean, from: Uint8Array): number {
  const { kernel } = terminals
  return kernel.update(() => {
    const terminal = kernel.fileWord(file, F.Target)
    const count = terminals.line(terminal).type(from)
    if (count > 0 || from.length === 0) {
      terminals.goOn(terminal)
      return count
    }
    return nonblocking ? -Errno.AGAIN : kernel.waitOn(slot, rowOf(terminal) + Y.MasterWait)
  })
}
