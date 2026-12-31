/**
 * What happens at one terminal: programs that print and one that reads, a shell that has started them, somebody who types, and
 * what gets in their way.
 */
import { Flush } from "../../../../kernel/tables/termios.ts"
import type { Checked } from "../../lock/changes.ts"
import { FIRST_OF_PART } from "../calls.ts"

export interface Writer {
  /** Letters of each call of `write`. A new line ends them. */
  readonly calls: readonly number[]
  /** A call hands over so many bytes at once, as `writev` does. */
  readonly piece: number
  /** It never waits in `write`, but in `poll`. Then its calls may end anywhere. */
  readonly polls: boolean
}
export enum Mode {
  /** Whole lines, and each key is shown. */
  LINES = 0,
  /** The same, and nothing is shown. */
  SILENT = 1,
  /** Each key at once. */
  KEYS = 2,
  /** Several keys, or those that come within a tenth of a second. */
  TIMED = 3,
}
export enum Key {
  INTERRUPT = 0x03,
  START = 0x11,
  STOP = 0x13,
}
/** So many letters and a new line, or one key. With both, the key comes first. All of it is typed at once. */
export interface Typed {
  readonly afterMs: number
  readonly letters: number
  /** The new line is left out. With whole lines, nobody can read these letters before more is typed. */
  readonly isOpen?: boolean
  readonly key?: Key
  /** Keys behind all that. */
  readonly last?: readonly Key[]
}
/** A signal to a program. */
export interface Sent {
  readonly to: number
  readonly afterMs: number
  readonly signal: number
}
export enum Asks {
  /** Another group is in front: that of the shell, or one of those that programs are in. */
  GROUP = 0,
  /** New settings, or new ones for which all typed input is thrown away. */
  MODE = 1,
  FRESH = 2,
  /** What was typed or printed, or both, is thrown away. */
  DROP = 3,
}
/** What the shell asks of the terminal. */
export interface Asked {
  readonly afterMs: number
  readonly what: Asks
  /** A `Mode`, a group, or a `Flush`. */
  readonly value: number
}
export const SHELLS_GROUP = -1
/** The page ends the Worker of a program, or that of the shell, which is `SHELL`. */
export const SHELL = -1
export interface Ended {
  readonly program: number
  readonly afterMs: number
  /** It is told first, and may still run for a while. */
  readonly marked: boolean
}
export interface TerminalPlan extends Checked {
  readonly writers: readonly Writer[]
  /** The last program reads all that is typed. */
  readonly reads: boolean
  /** Which group each program is in. The first one of a group leads it, and the first group begins in front. */
  readonly groups: readonly number[]
  readonly mode: Mode
  /** Whoever is not in front may not print. */
  readonly holdsBack: boolean
  readonly asks: readonly Asked[]
  readonly types: readonly Typed[]
  readonly sends: readonly Sent[]
  readonly ends: readonly Ended[]
  /** Workers of these programs may end by themselves, at any step. */
  readonly mortals: readonly number[]
  /** New sizes, each after so many milliseconds. */
  readonly sizes: readonly number[]
  /** The page shuts the terminal while programs use it. */
  readonly shutsAfterMs?: number | undefined
}
export const PAGE = 0
/** The actor of the first program. Its Worker has the number 0. */
export const FIRST_PROGRAM = 1
export const programsOf = ({ writers, reads }: TerminalPlan): number =>
  writers.length + Number(reads)
/** Behind the programs: whoever sends signals, and the shell. */
export const senderOf = (plan: TerminalPlan): number => programsOf(plan)
export const shellOf = (plan: TerminalPlan): number => programsOf(plan) + 1
export const workersOf = (plan: TerminalPlan): number => programsOf(plan) + 2
export const actorsOf = (plan: TerminalPlan): number => FIRST_PROGRAM + workersOf(plan)
/** Of a program, or of the shell. */
export const numberOf = (plan: TerminalPlan, program: number): number =>
  program === SHELL ? shellOf(plan) : program
export const actorFor = (number: number): number => FIRST_PROGRAM + number

export const setsMode = (what: Asks): boolean => what === Asks.MODE || what === Asks.FRESH
const isFlush = (value: number, side: Flush): boolean =>
  value === (side as number) || value === (Flush.BOTH as number)
/** Whether asking for this throws away what is printed, or what is typed. */
export const dropsOutput = (what: Asks, value: number): boolean =>
  what === Asks.DROP && isFlush(value, Flush.OUTPUT)
export const dropsInput = (what: Asks, value: number): boolean =>
  what === Asks.FRESH || (what === Asks.DROP && isFlush(value, Flush.INPUT))
/** Programs may be stopped because they are not in front. */
export const changesGroups = ({ groups, asks }: TerminalPlan): boolean =>
  groups.some((group) => group !== groups[0]) || asks.some(({ what }) => what === Asks.GROUP)

const [SIZE, SIZE_STEP] = [30, 10] as const
/** The size that the page asks for as its `i`th. */
export const sizeOf = (i: number): readonly [rows: number, columns: number] => [
  SIZE + i,
  SIZE + i * SIZE_STEP,
]

export enum N {
  /** A program is in the group `a`. */
  BEGINS = 1,
  /** A program is about to offer `a` bytes to `write`, and `write` has answered `a`. */
  WRITES = 2,
  WROTE = 3,
  /** It is about to say that its call ends here. */
  LEAVES = 4,
  /**
   * A program is about to read, and `read` has answered `a`. When `b` is 1, the call keeps that and goes on. After that come the `RUN`s
   * that make up what it got.
   */
  READS = 5,
  GOT = 6,
  /** Letters that count on, from writer `a`, beginning with the letter `b`, and `d` of them. */
  RUN = 7,
  /** It is through, a call has failed, or a signal has ended it. */
  DONE = 8,
  FAILED = 9,
  KILLED = 10,
  /** The page got `a` bytes to show. After that come their `RUN`s. */
  SHOWS = 11,
  /** The signal `b` is about to go to program `a`. */
  SENDS = 12,
  /**
   * The page is about to end the process of Worker `a`, or has heard that the Worker is gone. Later it has undone what that one left.
   */
  ENDS = 13,
  BURIED = 14,
  /** The shell is about to ask for `b`, an `Asks` with the value `a`. It has it, or was refused with an errno. */
  ASKS = 15,
  HAS = 16,
  REFUSED = 17,
  /** Somebody still runs long after all that the page had to do. Then it shuts the terminal. */
  GIVES_UP = 18,
  SHUTS = 19,
  /** What stands in the terminal's row in the end: rows and columns, the `Mode`, and the group in front. */
  SIZE = 20,
  MODE = 21,
  FRONT = 22,
  /** This Worker was told to stop, and does nothing more. */
  TOLD = 23,
  /** The last program has left, the page has all that it could get then, and looks for no more output. */
  LOOKED = 24,
  /** This program has waited for the lock, so it makes the same call once more. Nothing has come of it before. */
  AGAIN = 25,
  /** The page says at first that the kernel has the core in Rust. */
  IN_RUST = 26,
  /** A `read` that has kept some keys is over, and its last step has brought no more. */
  READ_ENDS = 27,
  /** Somebody types `a` keys on the page. */
  TYPES = 28,
  /** The page is about to ask for another size, or to look after its terminals. Whatever it was doing before that is over. */
  RESIZES = 29,
  LOOKS = 30,
}
/** What the simulator saw of the tables. Each word was `a` and is `b`. */
export enum Saw {
  /** Up to where the terminal has looked at what was typed. */
  RAW = FIRST_OF_PART,
  /** Up to where output goes, and from where on it is still there. */
  OUT = FIRST_OF_PART + 1,
  TAIL = FIRST_OF_PART + 2,
  /** From where to where there is input for a reader, with the line that is still being typed. */
  READ = FIRST_OF_PART + 3,
  EDIT = FIRST_OF_PART + 4,
  /** Whether output was stopped with a key. */
  FLOW = FIRST_OF_PART + 5,
  /** The flags for lines, echo and keys that are signals. */
  FLAGS = FIRST_OF_PART + 6,
  /** The group in front. */
  FRONT = FIRST_OF_PART + 7,
  /** The process in row `a` was stopped by the signal `b`, or goes on, when that is 0. */
  STOPPED = FIRST_OF_PART + 8,
  /** All that this actor has changed counts from now on, or was undone. */
  WHOLE = FIRST_OF_PART + 9,
  /** Up to where the page may take output. */
  SHOWN = FIRST_OF_PART + 10,
  /** Up to where the page has typed. */
  TYPED = FIRST_OF_PART + 11,
  /** Up to where the page may type over keys. */
  TAKEN = FIRST_OF_PART + 12,
  /** Who types and looks, a `Master`. */
  MASTER = FIRST_OF_PART + 13,
  /** Who hears of new keys, a bit for each process: a reader that waits, and whoever polls the terminal for anything, such as room. */
  WAITING = FIRST_OF_PART + 14,
  /** This actor has woken whoever sleeps for the word `a`. */
  WOKEN = FIRST_OF_PART + 15,
}
