import { LIST_WORDS, T } from "./layout.ts"
/** The part of a terminal's row that belongs to the rules. The first words change only under the lock. */
export enum L {
  RawTail = 0,
  OutHead = 1,
  /** Finished input is between `ReadTail` and `ReadHead`, the line that is being typed after it. */
  ReadTail = 2,
  ReadHead = 3,
  EditHead = 4,
  /** Where finished lines end. An empty one is an end of file. Only used in line mode. */
  LineTail = 5,
  LineHead = 6,
  /** The cursor's column, and where the typed line began. */
  Column = 7,
  Origin = 8,
  Flow = 9,
  /** What can be seen ends here while the output is stopped. */
  StopAt = 10,
  /** Echo after this mark can still be taken back by a signal key. */
  MarkAt = 11,
  MarkColumn = 12,
  MarkOrigin = 13,
  /** The next key is taken as it is. */
  Literal = 14,
  /** Counts arrivals of input. */
  Arrived = 15,
  STATE_WORDS = 16,

  RawHead = STATE_WORDS,
  OutTail = 17,
  /** Output up to here may be read. It follows from the words above, and is written after each of their updates. */
  Shown = 18,
  /** `RawTail` after each update that counts. The page may type over the keys before it, which no undo brings back any more. */
  Taken = 19,
  WORDS = 20,
}

export enum Flow {
  RUNNING = 0,
  STOPPED = 1,
  /** Stopped, and there was no room to keep the echo. */
  MUTED = 2,
  /** The same two, but a program has stopped it with `tcflow`. No key starts it again, only that program. */
  HELD = 3,
  HELD_MUTED = 4,
}

/** Sizes of the rings, each a power of two. */
export interface RingSizes {
  readonly raw: number
  readonly read: number
  readonly out: number
  /** So much of `out` a program leaves free when it prints and another program types, for the echo of that. Linux keeps as much. */
  readonly echo: number
  /** In lines. */
  readonly lines: number
  /** How much finished input there may be, and the longest typed line. Together at most `read`. */
  readonly readable: number
  readonly line: number
}

/** One terminal fits in one block of 64 KiB. */
export const RINGS: RingSizes = {
  raw: 8192,
  read: 16384,
  out: 32768,
  echo: 4096,
  lines: 1024,
  readable: 12288,
  line: 4096,
}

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

/**
 * What `P.TtyCall` says of a thread. A `read` that waits keeps what it has begun with until it is over, as on Linux, whatever new
 * settings say and whoever comes into the foreground: so many bytes at least, or 0 for a line, and the longest time between two of
 * them in tenths of a second.
 */
const KIND_BITS = 2
export enum TtyCall {
  NO_CALL = 0,
  WRITES = 1,
  READS = 2,
  KIND = (1 << KIND_BITS) - 1,
  LEAST_SHIFT = KIND_BITS,
  TENTHS_SHIFT = 10,
}

export const PTY_MAJOR = 0x8800

export const PTMX = 0x502
