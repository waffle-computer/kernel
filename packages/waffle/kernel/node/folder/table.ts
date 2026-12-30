/**
 * What the threads of a runtime share about the folder that is mounted: how it was mounted, and which descriptors of the computer are
 * open for files in it. The kernel's own tables have the rest: who has such a file open, and as what.
 *
 * A thread can still be in a call with a file when another one closes the last descriptor that programs have of it. If the computer's
 * descriptor went at that moment, its number could already be a stranger's file when the call uses it. So calls count themselves in
 * and out, and whoever is the last one out closes it. The row is free before the descriptor is: a thread that is stopped by force in
 * between leaves one open until this process ends. The other way round somebody would later close a number that is a stranger's.
 *
 * Every file that programs have open also has a number here, which is the same in all of its rows. The kernel's locks know it by that.
 * A turn guards the list of these numbers. **Nobody waits for the kernel's lock while he has a turn of this table, and nobody takes a turn
 * while he has that lock.** So neither ever waits for the other.
 */
import { atomicsWait } from "../../../proc/intrinsics/core.ts"
import { MAX_WORKERS } from "../../tables/layout.ts"
import type { Seen } from "./computer.ts"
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
  /** The thread that has the file for itself, see `noteOf`: it has not given it to the kernel yet, or closes it now. */
  THREAD: 6,
  /** What its opener has noted, or 0. */
  MARK: 7,
  /** Another descriptor of the same open file, once a program has changed whether it writes at the end. */
  OTHER: 8,
  /** The number of its file, or 0 as long as it has none. */
  NUMBER: 9,
  WORDS: 10,
} as const
/** The words of a file that has a number. */
const Known = {
  /** The next one with the same list, or the next one that is free. */
  NEXT: 0,
  /** By what the computer knows the file. All that Linux gives a device fits into 32 bits. */
  DEVICE: 1,
  /** 64 bits, in two words. */
  INODE: 2,
  WORDS: 4,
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
/** How the folder is mounted, behind the rows. */
const Mount = { NUMBER: 0, FLAGS: 1, UID: 2, GID: 3, WORDS: 4 } as const
/** The numbers of files, behind the turns: who has the turn there, whether the lists are whole, and the first number that is free. */
const Numbering = { TURN: 0, LISTS: 1, FREE: 2, WORDS: 4 } as const
/** What the lists of numbers are. In a new table there are none yet. */
const Lists = { IN_PARTS: 0, WHOLE: 1 } as const
const Flag = { READ_ONLY: 1, NOEXEC: 2, CROSS_MOUNTS: 4 } as const

/** The row of the folder itself. */
export const TOP = 0
/** As many as the kernel has rows for open files, the folder, and some for calls that still use what programs have closed. */
const ROWS = 4096 + 256
const ROW_BITS = 13
const ROW_MASK = (1 << ROW_BITS) - 1
const NONE = -1
const NO_THREAD = 0
/** What `numberOf` answers when the file has none. */
export const NO_NUMBER = 0
const NOTHING: readonly number[] = []
const HALF = 32n
/**
 * There are more numbers than rows, so whoever has a row always gets one. Those that no row has any more are only looked for when all have
 * been used, and then there are thousands.
 */
export const NUMBERS = 2 ** 13
const LIST_BITS = 12
/** Odd numbers whose bits are well mixed, for the list in which a file is. */
const MIX = [0x9e3779b1, 0x85ebca6b, 0xc2b2ae35] as const
const WORD_BITS = 32
const MOUNT = ROWS * Row.WORDS
/** Behind that, the words of each thread's `Turn`. When the kernel has as many as it can, as many again can still be on their way out. */
export const TURNS = 2 * MAX_WORKERS
const FIRST_TURN = MOUNT + Mount.WORDS
const NUMBERING = FIRST_TURN + TURNS * TURN_WORDS
const LISTS = NUMBERING + Numbering.WORDS
/** Numbers begin at 1. */
const KNOWN = LISTS + 2 ** LIST_BITS - Known.WORDS
export const TABLE_BYTES = (KNOWN + (NUMBERS + 1) * Known.WORDS) * Int32Array.BYTES_PER_ELEMENT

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
const known = (number: number, word: number): number => KNOWN + number * Known.WORDS + word
/**
 * What says that the thread with this turn has the file of this ticket for itself. It is the ticket, with the turn plus one in the place of
 * the row. So a thread that is late, and says so when the row has another file already, says nothing about that one.
 */
const noteOf = (ticket: number, turn: number): number => (ticket & ~ROW_MASK) | (turn + 1)
/** Whether programs have the file of this ticket in a row with this state. */
const isKeptIn = (state: number, ticket: number): boolean =>
  state >>> State.USE_SHIFT === ticket >>> ROW_BITS && (state & State.KEPT) !== 0
/** The list in which a file is, by what the computer knows it by. */
function listOf(file: ArrayLike<number>): number {
  const mixed = MIX.reduce((sum, odd, word) => Math.imul(sum ^ file[word]!, odd), 0)
  return LISTS + (mixed >>> (WORD_BITS - LIST_BITS))
}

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
      this.words[at(row, Row.THREAD)] = noteOf(this.ticketOf(row), turn)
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
    const note = noteOf(this.ticketOf(row), turn)
    Atomics.compareExchange(this.words, at(row, Row.THREAD), note, NO_THREAD)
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
   * Notes that the thread with this turn is going to call `drop`, because it can't close a descriptor at once. When it ends before that,
   * whoever ends it does so. Nothing else changes here: after a second step the thread could be ended between the two. False when
   * programs don't have the file any more.
   */
  dropLater(ticket: number, turn: number): boolean {
    if (ticket === NONE) return false
    const { words } = this
    const thread = at(ticket & ROW_MASK, Row.THREAD)
    const note = noteOf(ticket, turn)
    for (;;) {
      const before = Atomics.load(words, thread)
      if (!this.isKept(ticket)) return false
      if (Atomics.compareExchange(words, thread, before, note) === before) return true
    }
  }
  /** Nobody gets into the folder any more. The caller is counted in, so he is the one who closes it. */
  shut(): void {
    this.change(this.ticketOf(TOP), (state) => (state + State.USER) & ~State.KEPT)
  }
  /**
   * Changes the state of a row that programs still have, if it is the same use of the row. Nobody has one without a ticket: another
   * thread can close a file just before a call asks for its ticket.
   */
  private change(ticket: number, to: (state: number) => number): boolean {
    if (ticket === NONE) return false
    const { words } = this
    const state = at(ticket & ROW_MASK, Row.STATE)
    for (;;) {
      const now = Atomics.load(words, state)
      if (!isKeptIn(now, ticket)) return false
      if (Atomics.compareExchange(words, state, now, to(now)) === now) return true
    }
  }
  private isKept(ticket: number): boolean {
    return isKeptIn(Atomics.load(this.words, at(ticket & ROW_MASK, Row.STATE)), ticket)
  }
  /** Nobody else can get in any more. */
  private free(row: number): readonly number[] {
    const { words } = this
    const files = this.filesOf(row)
    const use = (Atomics.load(words, at(row, Row.STATE)) >>> State.USE_SHIFT) + 1
    words[at(row, Row.THREAD)] = NO_THREAD
    // The kernel has let go of the file before, and of its locks. So the number can be another file's from now on.
    Atomics.store(words, at(row, Row.NUMBER), NO_NUMBER)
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
    for (const row of taken) this.giveTurnOf(at(row, Row.TURN), turn)
    this.giveTurnOf(NUMBERING + Numbering.TURN, turn)
    const files = counted.flatMap((row) => this.leave(row))
    // The row can be given back at any moment, and then another thread has it for another file.
    const own = taken
      .map((row) => this.ticketOf(row))
      .filter((ticket) => {
        const note = Atomics.load(words, at(ticket & ROW_MASK, Row.THREAD))
        return note === noteOf(ticket, turn)
      })
    return files.concat(own.flatMap((ticket) => this.drop(ticket)))
  }
  /**
   * The runtime is over, and nobody has any file from now on. Answers the descriptors to close. But a thread can still be in a call that
   * the computer doesn't end. A file that it uses there is closed by whoever counts it out, and one that it was about to close is closed
   * here, so it finds nothing to close any more. Only the page may close the folder itself, so that stays open when a thread is in it.
   */
  left(): readonly number[] {
    const rows = this.taken().filter((row) => row !== TOP || this.users(TOP) === 0)
    return rows.flatMap((row) => this.drop(this.ticketOf(row)))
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

  set(row: number, { file, isShut, isAppending }: Opened): void {
    const { words } = this
    words[at(row, Row.FLAGS)] = (isShut ? Is.SHUT : 0) | (isAppending ? Is.APPENDING : 0)
    words[at(row, Row.TURN)] = Turn.FREE
    words[at(row, Row.MARK)] = 0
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
   * Gives the file in this row its number, before anybody can use the row. That is the one that its other rows have, if there are any. The
   * thread with this turn has the row.
   */
  giveNumber(row: number, { dev, ino }: Pick<Seen, "dev" | "ino">, thread: number): void {
    const file = [dev, ino, ino >> HALF].map((part) => Number(BigInt.asIntN(WORD_BITS, part)))
    this.takeTurn(NUMBERING + Numbering.TURN, thread)
    try {
      Atomics.store(this.words, at(row, Row.NUMBER), this.findNumber(file) || this.newNumber(file))
    } finally {
      this.giveTurn(NUMBERING + Numbering.TURN)
    }
  }
  numberOf(row: number): number {
    return Atomics.load(this.words, at(row, Row.NUMBER))
  }

  // Whoever is in these has the turn at the numbers. A thread that is stopped by force in the middle leaves lists that are whole, or that
  // say of themselves that they are not.

  private findNumber(file: readonly number[]): number {
    const { words } = this
    if (words[NUMBERING + Numbering.LISTS] !== Lists.WHOLE) this.sortNumbers()
    let number = words[listOf(file)]!
    while (number !== NO_NUMBER && !this.isFile(number, file))
      number = words[known(number, Known.NEXT)]!
    return number
  }
  private isFile(number: number, file: readonly number[]): boolean {
    return file.every((part, word) => this.words[known(number, Known.DEVICE) + word] === part)
  }
  private newNumber(file: readonly number[]): number {
    const { words } = this
    const free = NUMBERING + Numbering.FREE
    if (words[free] === NO_NUMBER) this.sortNumbers()
    const number = words[free]!
    if (number === NO_NUMBER) throw new Error("more files are open in the folder than it has rows")
    words[free] = words[known(number, Known.NEXT)]!
    words.set(file, known(number, Known.DEVICE))
    this.putFirst(listOf(file), number)
    return number
  }
  /** Finds out which numbers no row has any more, and makes all lists anew. A row that is given back meanwhile counts as one. */
  private sortNumbers(): void {
    const { words } = this
    Atomics.store(words, NUMBERING + Numbering.LISTS, Lists.IN_PARTS)
    words.fill(NO_NUMBER, LISTS, LISTS + 2 ** LIST_BITS)
    words[NUMBERING + Numbering.FREE] = NO_NUMBER
    const used = new Set(Array.from({ length: ROWS }, (_, row) => this.numberOf(row)))
    for (let number = NUMBERS; number > NO_NUMBER; number--) {
      const file = words.subarray(known(number, Known.DEVICE), known(number, Known.WORDS))
      this.putFirst(used.has(number) ? listOf(file) : NUMBERING + Numbering.FREE, number)
    }
    Atomics.store(words, NUMBERING + Numbering.LISTS, Lists.WHOLE)
  }
  private putFirst(list: number, number: number): void {
    const { words } = this
    words[known(number, Known.NEXT)] = words[list]!
    Atomics.store(words, list, number)
  }
  /**
   * Does something with the position, and nobody else does meanwhile: processes that share an open file read one after the other,
   * as on Linux. `work` answers the new position, or something negative to leave it.
   */
  move(row: number, thread: number, work: (position: number) => number): number {
    const { numbers } = this
    const turn = at(row, Row.TURN)
    this.takeTurn(turn, thread)
    try {
      const position = work(numbers[at(row, Row.POSITION) >> 1]!)
      if (position >= 0) numbers[at(row, Row.POSITION) >> 1] = position
      return position
    } finally {
      this.giveTurn(turn)
    }
  }
  /** Waits for the turn whose word this is. */
  protected takeTurn(turn: number, thread: number): void {
    const { words } = this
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
  protected giveTurn(turn: number): void {
    const { words } = this
    const was = Atomics.exchange(words, turn, Turn.FREE)
    if ((was & Turn.WAITED_FOR) !== 0) Atomics.notify(words, turn)
  }
  /** In place of a thread that has ended while it had it. */
  private giveTurnOf(turn: number, thread: number): void {
    const was = Atomics.load(this.words, turn)
    if (was >> Turn.THREAD_SHIFT === thread + 1) this.giveTurn(turn)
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
