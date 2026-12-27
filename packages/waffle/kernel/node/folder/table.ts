/**
 * What the threads of a runtime share about the folder that is mounted: how it was mounted, and which descriptors of the computer are
 * open for files in it. The kernel's own tables have the rest: who has such a file open, and as what.
 *
 * A thread can still be in a call with a file when another one closes the last descriptor that programs have of it. If the computer's
 * descriptor went at that moment, its number could already be a stranger's file when the call uses it. So calls count themselves in
 * and out, and whoever is the last one out closes it. The row is free before the descriptor is: a thread that is stopped by force in
 * between leaves one open until this process ends. The other way round somebody would later close a number that is a stranger's.
 */
import { atomicsWait } from "../../../proc/intrinsics/core.ts"
import { MAX_WORKERS } from "../../core.ts"
import { TURN_WORDS } from "./turn.ts"
import type { Entry } from "./walk.ts"

/** The words of a row. */
const Row = {
  STATE: 0,
  /** The computer's descriptor. */
  FILE: 1,
  /** What is so for as long as it is open, see `Is`. */
  FLAGS: 2,
  /** Who reads or writes at the position. */
  TURN: 3,
  /** A Float64, in two words. */
  POSITION: 4,
  /** The thread that has the file for itself, by its turn, plus one: it has not given it to the kernel yet, or closes it now. */
  THREAD: 6,
  /** What its opener has noted, or 0. */
  MARK: 7,
  /** Another descriptor of the same open file, once a program has changed whether it writes at the end. */
  OTHER: 8,
  /** The numbers by which the computer knows the file. All that Linux gives a device fits into 32 bits. */
  DEVICE: 9,
  /** 64 bits, in two words. */
  INODE: 10,
  /** The number by which locks know it, or 0. Only few files ever need one. */
  LOCK: 12,
  WORDS: 16,
} as const
const Is = {
  /** The empty directory that a program sees where another file system is mounted. */
  SHUT: 1,
  /** What is written through `FILE` goes to the end. */
  APPENDING: 2,
} as const
/** A state has the number of calls that use the row, two flags, and above them a number that is another one with each use of the row. */
const State = {
  USER: 1,
  USERS: 0xfff,
  /** Programs have it open, or the folder is mounted. */
  KEPT: 0x1000,
  /** Somebody has the row. */
  TAKEN: 0x2000,
  USE_SHIFT: 14,
} as const
/** Whose turn it is at the position: a flag, and above it the thread, by its turn plus one. */
const Turn = { FREE: 0, WAITED_FOR: 1, THREAD_SHIFT: 1 } as const
/** How the folder is mounted, behind the rows, and how many rows have a number for locks. */
const Mount = { NUMBER: 0, FLAGS: 1, UID: 2, GID: 3, LOCKED: 4, WORDS: 6 } as const
const Flag = { READ_ONLY: 1, NOEXEC: 2, CROSS_MOUNTS: 4 } as const

/** The row of the folder itself. */
export const TOP = 0
/** As many as the kernel has rows for open files, the folder, and some for calls that still use what programs have closed. */
const ROWS = 4096 + 256
const ROW_BITS = 13
const ROW_MASK = (1 << ROW_BITS) - 1
const NONE = -1
const NO_THREAD = 0
const NO_LOCK = 0
const NONE_LOCKED = 0
const NOTHING: readonly number[] = []
/** So locks never take a file of the folder for one of the store, whose numbers are far below, or of `/proc`, whose are above. */
const FIRST_LOCK = 2 ** 29
const HALF = 32n
const MOUNT = ROWS * Row.WORDS
/** Behind that, the words of each thread's `Turn`. When the kernel has as many as it can, as many again can still be on their way out. */
export const TURNS = 2 * MAX_WORKERS
const FIRST_TURN = MOUNT + Mount.WORDS
export const TABLE_BYTES = (FIRST_TURN + TURNS * TURN_WORDS) * Int32Array.BYTES_PER_ELEMENT

export interface MountedAs {
  /** The number of the computer's mount that the folder is in. */
  readonly mount: number
  readonly readOnly: boolean
  readonly noexec: boolean
  readonly crossMounts: boolean
  /** Whose files programs take those for that belong to the user of this process. */
  readonly owner: { readonly uid: number; readonly gid: number }
}
/** What somebody has opened. */
export interface Opened extends Entry {
  /** Whether all that is written through the descriptor goes to the end. */
  readonly isAppending?: boolean
}
const at = (row: number, word: number): number => row * Row.WORDS + word

export class Table {
  private readonly words: Int32Array
  private readonly numbers: Float64Array
  /** Where to look for a free row first. */
  private hint = TOP + 1
  constructor(readonly buffer: SharedArrayBuffer) {
    this.words = new Int32Array(buffer)
    this.numbers = new Float64Array(buffer)
  }

  // Who uses a row

  /**
   * Takes a free row for a file that the thread with this turn is about to open, and counts it in. Answers its number, or -1 when
   * there is none.
   */
  take(turn: number): number {
    const rows = ROWS - 1
    for (let i = 0; i < rows; i++) {
      const row = 1 + ((this.hint - 1 + i) % rows)
      if (!this.takeRow(row)) continue
      this.words[at(row, Row.THREAD)] = turn + 1
      this.hint = row + 1
      return row
    }
    return NONE
  }
  takeRow(row: number): boolean {
    const { words } = this
    const state = Atomics.load(words, at(row, Row.STATE))
    if ((state & State.TAKEN) !== 0) return false
    const taken = state | State.TAKEN | State.KEPT | State.USER
    if (Atomics.compareExchange(words, at(row, Row.STATE), state, taken) !== state) return false
    words[at(row, Row.THREAD)] = NO_THREAD
    words[at(row, Row.FILE)] = NONE
    words[at(row, Row.OTHER)] = NONE
    return true
  }
  /** The kernel has it, and says when it is closed. That can be so already, and then the row is the thread's that closes it. */
  give(row: number, turn: number): void {
    Atomics.compareExchange(this.words, at(row, Row.THREAD), turn + 1, NO_THREAD)
  }
  /** What the kernel notes for the file. It is for nothing else, also when the row is another file's later. */
  ticketOf(row: number): number {
    return row | ((Atomics.load(this.words, at(row, Row.STATE)) >>> State.USE_SHIFT) << ROW_BITS)
  }
  /** Counts the caller in. Answers the row, or -1 when programs don't have the file any more. */
  enter(ticket: number): number {
    const row = ticket & ROW_MASK
    const isKept = this.change(ticket, (state) => state + State.USER)
    return isKept ? row : NONE
  }
  /** Counts the caller out. Answers the descriptors to close. */
  leave(row: number): readonly number[] {
    const before = Atomics.sub(this.words, at(row, Row.STATE), State.USER)
    return (before & (State.USERS | State.KEPT)) === State.USER ? this.free(row) : NOTHING
  }
  /**
   * Programs have closed the file. Answers the descriptors to close, which are none when a call still uses it. It may be told more than
   * once: when a thread ends in the middle of a change of the kernel, another one makes that change again.
   */
  drop(ticket: number): readonly number[] {
    const row = ticket & ROW_MASK
    let before = 0
    const isKept = this.change(ticket, (state) => (before = state) & ~State.KEPT)
    return isKept && (before & State.USERS) === 0 ? this.free(row) : NOTHING
  }
  /**
   * The same for a thread that can't close a descriptor at once. It is counted in until it has done that, and when it ends before,
   * whoever ends it does. Answers the row, or -1 when somebody else has been told before.
   */
  dropFor(ticket: number, turn: number): number {
    const row = ticket & ROW_MASK
    if (!this.change(ticket, (state) => (state + State.USER) & ~State.KEPT)) return NONE
    this.words[at(row, Row.THREAD)] = turn + 1
    return row
  }
  /**
   * Counts out whoever has the row from `dropFor`. Others can still be in a call with it, for longer than this thread lives. So the row
   * is not this thread's any more before that.
   */
  leaveDropped(row: number): readonly number[] {
    this.words[at(row, Row.THREAD)] = NO_THREAD
    return this.leave(row)
  }
  /**
   * Changes the state of a row that programs still have, if it is the same use of the row. Nobody has one without a ticket: another
   * thread can close a file just before a call asks for its ticket.
   */
  private change(ticket: number, to: (state: number) => number): boolean {
    if (ticket === NONE) return false
    const { words } = this
    const row = ticket & ROW_MASK
    const state = at(row, Row.STATE)
    for (;;) {
      const now = Atomics.load(words, state)
      const isSame = now >>> State.USE_SHIFT === ticket >>> ROW_BITS
      if (!isSame || (now & State.KEPT) === 0) return false
      if (Atomics.compareExchange(words, state, now, to(now)) === now) return true
    }
  }
  /** Nobody else can get in any more. */
  private free(row: number): readonly number[] {
    const { words } = this
    const files = this.filesOf(row)
    const use = (Atomics.load(words, at(row, Row.STATE)) >>> State.USE_SHIFT) + 1
    words[at(row, Row.THREAD)] = NO_THREAD
    if (Atomics.exchange(words, at(row, Row.LOCK), NO_LOCK) !== NO_LOCK)
      Atomics.sub(words, MOUNT + Mount.LOCKED, 1)
    Atomics.store(words, at(row, Row.STATE), use << State.USE_SHIFT)
    return files
  }
  private filesOf(row: number): readonly number[] {
    const { words } = this
    return [words[at(row, Row.FILE)]!, words[at(row, Row.OTHER)]!].filter((file) => file !== NONE)
  }
  /**
   * The thread with this turn has ended while it was counted in these rows. Gives back what it had, and answers the descriptors to
   * close.
   */
  leftBy(turn: number, counted: readonly number[]): readonly number[] {
    const { words } = this
    const taken = this.taken()
    for (const row of taken) this.giveTurnOf(row, turn)
    const files = counted.flatMap((row) => this.leave(row))
    const own = taken.filter((row) => words[at(row, Row.THREAD)] === turn + 1)
    return files.concat(
      own.flatMap((row) =>
        this.isKept(row) ? this.drop(this.ticketOf(row)) : this.leaveDropped(row),
      ),
    )
  }
  private isKept(row: number): boolean {
    return (Atomics.load(this.words, at(row, Row.STATE)) & State.KEPT) !== 0
  }
  /**
   * All descriptors that are still open. Only for when no thread runs any more. One that was stopped by force can be in a call of the
   * computer that never ends, and whoever closed its file would wait for that too.
   */
  left(): readonly number[] {
    const rows = this.taken().filter((row) => this.users(row) === 0)
    return rows.flatMap((row) => this.filesOf(row))
  }
  /** Whether anything has a row beside the folder itself. */
  get hasFiles(): boolean {
    for (let row = TOP + 1; row < ROWS; row++) if (this.isTaken(row)) return true
    return false
  }
  private users(row: number): number {
    return Atomics.load(this.words, at(row, Row.STATE)) & State.USERS
  }
  private taken(): readonly number[] {
    const rows = Array.from({ length: ROWS }, (_, row) => row)
    return rows.filter((row) => this.isTaken(row))
  }
  private isTaken(row: number): boolean {
    return (Atomics.load(this.words, at(row, Row.STATE)) & State.TAKEN) !== 0
  }
  turnAt(turn: number): Int32Array {
    const first = FIRST_TURN + turn * TURN_WORDS
    return this.words.subarray(first, first + TURN_WORDS)
  }

  // What is in a row. For those who are counted in.

  set(row: number, { file, seen, isShut, isAppending }: Opened): void {
    const { words } = this
    words[at(row, Row.FLAGS)] = (isShut ? Is.SHUT : 0) | (isAppending ? Is.APPENDING : 0)
    words[at(row, Row.TURN)] = Turn.FREE
    words[at(row, Row.MARK)] = 0
    words[at(row, Row.DEVICE)] = Number(BigInt.asIntN(32, seen.dev))
    words[at(row, Row.INODE)] = Number(BigInt.asIntN(32, seen.ino))
    words[at(row, Row.INODE) + 1] = Number(BigInt.asIntN(32, seen.ino >> HALF))
    this.numbers[at(row, Row.POSITION) >> 1] = 0
    // From now on others may use it.
    Atomics.store(words, at(row, Row.FILE), file)
  }
  /** The descriptor, or -1 as long as nobody has opened the file. */
  fileOf(row: number): number {
    return Atomics.load(this.words, at(row, Row.FILE))
  }
  /** The descriptor that writes at the end, or the one that does not. -1 when nobody has opened that one. */
  fileFor(row: number, isAppending: boolean): number {
    const { words } = this
    const isUsual = ((words[at(row, Row.FLAGS)]! & Is.APPENDING) !== 0) === isAppending
    return isUsual ? this.fileOf(row) : Atomics.load(words, at(row, Row.OTHER))
  }
  /** Notes the one that `fileFor` has missed. False when another thread was faster. */
  setOther(row: number, file: number): boolean {
    return Atomics.compareExchange(this.words, at(row, Row.OTHER), NONE, file) === NONE
  }
  mark(row: number, mark: number): void {
    this.words[at(row, Row.MARK)] = mark
  }
  markOf(row: number): number {
    return this.words[at(row, Row.MARK)]!
  }
  isShut(row: number): boolean {
    return (this.words[at(row, Row.FLAGS)]! & Is.SHUT) !== 0
  }
  /**
   * The number by which locks know a file, whatever rows it has. 0 as long as nobody has opened it, and when it is closed: the kernel
   * asks again when a thread has ended in the middle of that, and by then the row can be another file's. The kernel's lock is held.
   */
  lockOf(ticket: number): number {
    const { words } = this
    const row = ticket & ROW_MASK
    if (this.ticketOf(row) !== ticket) return NO_LOCK
    const own = Atomics.load(words, at(row, Row.LOCK))
    // What the row says of its file is still that of the last one.
    if (own !== NO_LOCK || this.fileOf(row) === NONE) return own
    if (Atomics.load(words, MOUNT + Mount.LOCKED) === NONE_LOCKED)
      return this.noteLock(row, FIRST_LOCK)
    const used = new Set<number>()
    for (let other = TOP + 1; other < ROWS; other++) {
      const lock = Atomics.load(words, at(other, Row.LOCK))
      if (lock === NO_LOCK) continue
      used.add(lock)
      // Its number is read again after that. A row that was freed in this moment has none any more, and may be another file's.
      if (this.isSameFile(row, other) && Atomics.load(words, at(other, Row.LOCK)) === lock)
        return this.noteLock(row, lock)
    }
    let lock = FIRST_LOCK
    while (used.has(lock)) lock++
    return this.noteLock(row, lock)
  }
  private noteLock(row: number, lock: number): number {
    Atomics.add(this.words, MOUNT + Mount.LOCKED, 1)
    Atomics.store(this.words, at(row, Row.LOCK), lock)
    return lock
  }
  private isSameFile(one: number, other: number): boolean {
    const { words } = this
    const numbers = [Row.DEVICE, Row.INODE, Row.INODE + 1]
    return numbers.every((word) => words[at(one, word)] === words[at(other, word)])
  }
  /**
   * Does something with the position, and nobody else does meanwhile: processes that share an open file read one after the other,
   * as on Linux. `work` answers the new position, or something negative to leave it.
   */
  move(row: number, thread: number, work: (position: number) => number): number {
    const { numbers } = this
    this.takeTurn(row, thread)
    try {
      const position = work(numbers[at(row, Row.POSITION) >> 1]!)
      if (position >= 0) numbers[at(row, Row.POSITION) >> 1] = position
      return position
    } finally {
      this.giveTurn(row)
    }
  }
  private takeTurn(row: number, thread: number): void {
    const { words } = this
    const turn = at(row, Row.TURN)
    const own = (thread + 1) << Turn.THREAD_SHIFT
    for (;;) {
      const was = Atomics.compareExchange(words, turn, Turn.FREE, own)
      if (was === Turn.FREE) return
      const waited = was | Turn.WAITED_FOR
      if (Atomics.compareExchange(words, turn, was, waited) === was)
        atomicsWait(words, turn, waited)
    }
  }
  /** All who wait are told. If it were one, he could be ended before he takes it, and the others would wait for ever. */
  private giveTurn(row: number): void {
    const { words } = this
    const turn = at(row, Row.TURN)
    const was = Atomics.exchange(words, turn, Turn.FREE)
    if ((was & Turn.WAITED_FOR) !== 0) Atomics.notify(words, turn)
  }
  /** In place of a thread that has ended while it had it. */
  private giveTurnOf(row: number, thread: number): void {
    const was = Atomics.load(this.words, at(row, Row.TURN))
    if (was >> Turn.THREAD_SHIFT === thread + 1) this.giveTurn(row)
  }

  // The mount

  mounted({ mount, readOnly, noexec, crossMounts, owner }: MountedAs): void {
    const { words } = this
    const flags =
      (readOnly ? Flag.READ_ONLY : 0) |
      (noexec ? Flag.NOEXEC : 0) |
      (crossMounts ? Flag.CROSS_MOUNTS : 0)
    words.set([mount, flags, owner.uid, owner.gid], MOUNT)
  }
  get mountedAs(): MountedAs {
    const { words } = this
    const flags = words[MOUNT + Mount.FLAGS]!
    return {
      mount: words[MOUNT + Mount.NUMBER]!,
      readOnly: (flags & Flag.READ_ONLY) !== 0,
      noexec: (flags & Flag.NOEXEC) !== 0,
      crossMounts: (flags & Flag.CROSS_MOUNTS) !== 0,
      owner: { uid: words[MOUNT + Mount.UID]!, gid: words[MOUNT + Mount.GID]! },
    }
  }
}
