/** Random programs that share FIFOs, and files with locks on them, for `together.ts`. */
import { FdFlag, Whence } from "../../../kernel/abi/wire.ts"
import { F, isStored } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { LockMode, NO_END } from "../../../kernel/core-ts/terminals/kernel/locks.ts"
import { FOLLOW } from "../core.ts"
import { AT_CWD } from "../world.ts"
import { Command, FIFO, Flock } from "./added.ts"
import { Rights } from "./programs.ts"
import {
  type Dice,
  GUEST_PAGES,
  habitsOf,
  type Name,
  OPENED,
  OUT,
  PAGE,
  PATH,
  type Side,
  type Step,
  stepOf,
  type Subject,
} from "./together.ts"

const MADE = "/open/made"
/** Few files, so that everybody meets. */
const [FIFOS, LOCKED] = [
  [FIFO, FIFO, MADE],
  ["/open/a", "/open/a", "/open/b", "/open"],
] as const
/** Where the bytes of locks begin and end. Many of them touch. */
const PLACES = [0, 0, 1, 5, 10, 11, 20, 30] as const
const LENGTHS = [0, 0, 1, 4, 5, 6, 10, 20, -1, -5] as const
const OPERATIONS = [Flock.SHARED, Flock.EXCLUSIVE, Flock.EXCLUSIVE, Flock.UNLOCK] as const
const MODES = [LockMode.READ, LockMode.WRITE, LockMode.WRITE, LockMode.NONE] as const
const COMMANDS = [
  Command.GET,
  Command.SET,
  Command.SET_WAIT,
  Command.SET_WAIT,
  Command.GET_FILE,
  Command.SET_FILE,
  Command.SET_WAIT_FILE,
] as const
const PERMISSIONS = [0o666, 0o666, 0o600, 0o7777, -1] as const
/** What no program should ask for. */
const [WRONG_OPERATIONS, WRONG_NUMBERS] = [
  [0, 3, 12, 16, -1],
  [-1, 3, 6, 9, 100],
] as const

/** Below 0 when the descriptor isn't open. */
function fileOf(side: Side, slot: number, fd: number): number {
  const { kernel } = side.workers[0]!
  return kernel.file(kernel.homeOf(slot), fd)
}

/** The process whose turn it is, and the numbers that say what it does. */
interface Turn {
  readonly dice: Dice
  readonly side: Side
  readonly slot: number
}

const call = (slot: number, name: Name, ...args: readonly number[]): Step => ({
  text: `${name}(${args.join()})`,
  run: (at) => at.call(slot, name, args),
})
/** A call with a path, after some arguments and before the others. */
const withPath = (
  slot: number,
  name: Name,
  path: string,
  before: readonly number[],
  after: readonly number[],
): Step => ({
  text: `${name}(${path}, ${after.join()})`,
  run: (at) => {
    const bytes = new Uint8Array(at.runners.get(slot)!.place.memory!.buffer)
    // Browsers don't let `encodeInto` write to shared memory.
    const encoded = new TextEncoder().encode(path)
    bytes.set(encoded, PATH)
    return at.call(slot, name, before.concat(PATH, encoded.length, after))
  },
})
const open = (slot: number, path: string, rights: number, fdFlags: number): Step =>
  withPath(slot, "open", path, [AT_CWD, FOLLOW], [0, rights, 0, fdFlags, 0, OPENED])

function openFifo({ dice, side, slot }: Turn): Step {
  const rights = dice.of([Rights.READ, Rights.READ, Rights.WRITE, Rights.WRITE, Rights.BOTH, 0])
  // While an open waits, the descriptor is there in TypeScript already, for other threads and for handlers. In Rust, as on
  // Linux, it isn't.
  const { hasThreads, hasHandlers } = side.habits
  const waits = !hasThreads && !hasHandlers && !dice.rarely(3)
  return open(slot, dice.of(FIFOS), rights, waits ? 0 : FdFlag.NONBLOCK)
}

/** Rust also locks what isn't in the store, as Linux does. */
function canLock({ side, slot }: Turn, fd: number): boolean {
  const file = fileOf(side, slot, fd)
  return file < 0 || isStored(side.workers[0]!.kernel.fileWord(file, F.Kind))
}

function flock(turn: Turn, fd: number): Step {
  const { dice, side, slot } = turn
  if (!canLock(turn, fd)) return call(slot, "close", fd)
  // For a descriptor that isn't open too, Rust and Linux look at the operation first.
  const isWrong = fileOf(side, slot, fd) >= 0 && dice.rarely(20)
  const operation = isWrong ? dice.of(WRONG_OPERATIONS) : dice.of(OPERATIONS)
  return call(slot, "flock", fd, operation | (dice.rarely(2) ? Flock.NONBLOCK : 0))
}

function lock(turn: Turn, fd: number): Step {
  const { dice, side, slot } = turn
  if (!canLock(turn, fd)) return call(slot, "close", fd)
  const chosen = dice.rarely(30) ? dice.of(WRONG_NUMBERS) : dice.of(COMMANDS)
  const canWait = chosen === Command.SET_WAIT || chosen === Command.SET_WAIT_FILE
  const waiting = side.habits.filesWait ? Command.SET_WAIT_FILE : Command.SET_WAIT
  const command = canWait ? waiting : chosen
  // The other places can move while the call waits. TypeScript looks there again then, and Rust and Linux don't.
  const places = canWait ? [Whence.SET] : [Whence.SET, Whence.SET, Whence.CUR, Whence.END]
  const seldom = (wrong: readonly number[], right: readonly number[]): number =>
    dice.of(dice.rarely(40) ? wrong : right)
  return call(
    slot,
    "lock",
    fd,
    command,
    seldom(WRONG_NUMBERS, MODES),
    seldom(WRONG_NUMBERS, places),
    seldom([-10, NO_END, NO_END - 1], PLACES),
    dice.of(LENGTHS),
    dice.rarely(40) ? GUEST_PAGES * PAGE - 23 : OUT,
  )
}

function choose(dice: Dice, side: Side, slot: number, index: number): Step {
  const turn = { dice, side, slot }
  const fd = dice.rarely(20) ? dice.of([-1, 64, 1000]) : dice.below(6)
  switch (dice.below(20)) {
    case 0:
    case 1:
    case 2:
      return openFifo(turn)
    case 3:
    case 4:
      return open(slot, dice.of(LOCKED), dice.of([Rights.READ, Rights.BOTH, Rights.BOTH]), 0)
    case 5:
      return dice.rarely(2)
        ? withPath(slot, "unlink", MADE, [AT_CWD], [])
        : withPath(slot, "mkfifo", MADE, [AT_CWD], [dice.of(PERMISSIONS)])
    case 6:
    case 7:
    case 8:
      return flock(turn, fd)
    case 9:
    case 10:
    case 11:
    case 12:
      return lock(turn, fd)
    case 13:
      return call(slot, "close", fd)
    default:
      return stepOf(dice, side, slot, index)
  }
}
export const SHARED: Subject = {
  habitsOf: (seed) => ({ ...habitsOf(seed), filesWait: seed % 5 === 0 }),
  choose,
  failsLate: true,
}
