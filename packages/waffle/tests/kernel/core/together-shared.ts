/** Random programs that share FIFOs, and files with locks on them, for `together.ts`. */
import { FdFlag, Whence } from "../../../kernel/abi/wire.ts"
import { F, isStored } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { FileType } from "../../../kernel/core-ts/files/src/store.ts"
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
/** What no program should ask for. */
const [WRONG_OPERATIONS, WRONG_NUMBERS] = [
  [0, 3, 12, 16, -1],
  [-1, 3, 6, 9, 100],
] as const

function choose(dice: Dice, side: Side, slot: number, index: number): Step {
  const call = (name: Name, ...args: readonly number[]): Step => ({
    text: `${name}(${args.join()})`,
    run: (at) => at.call(slot, name, args),
  })
  const open = (path: string, rights: number, fdFlags: number): Step => ({
    text: `open(${path}, ${rights}, ${fdFlags})`,
    run: (at) => {
      const bytes = new Uint8Array(at.runners.get(slot)!.place.memory!.buffer)
      const { written } = new TextEncoder().encodeInto(path, bytes.subarray(PATH))
      return at.call(slot, "open", [
        AT_CWD,
        FOLLOW,
        PATH,
        written,
        0,
        rights,
        0,
        fdFlags,
        0,
        OPENED,
      ])
    },
  })
  const fd = dice.rarely(20) ? dice.of([-1, 64, 1000]) : dice.below(6)
  /** Rust also locks what isn't in the store, as Linux does. */
  const canLock = (): boolean => {
    const { task, worker } = side.runners.get(slot)!
    const { kernel } = worker
    const file = kernel.file(kernel.homeOf(task.slot), fd)
    return file < 0 || isStored(kernel.fileWord(file, F.Kind))
  }
  switch (dice.below(20)) {
    case 0:
    case 1:
    case 2: {
      const rights = dice.of([Rights.READ, Rights.READ, Rights.WRITE, Rights.WRITE, Rights.BOTH, 0])
      return open(dice.of(FIFOS), rights, dice.rarely(3) ? FdFlag.NONBLOCK : 0)
    }
    case 3:
    case 4:
      return open(dice.of(LOCKED), dice.of([Rights.READ, Rights.BOTH, Rights.BOTH]), 0)
    case 5:
      return dice.rarely(2)
        ? {
            text: `unlink(${MADE})`,
            run: (at) => {
              const { worker, task } = at.runners.get(slot)!
              return worker.calls.unlink(task, AT_CWD, MADE)
            },
          }
        : {
            text: `mkfifo(${MADE})`,
            run: (at) => {
              const { worker, task } = at.runners.get(slot)!
              const directory = worker.calls.base(task, AT_CWD, MADE)
              return Math.sign(worker.files.node(directory, MADE, FileType.FIFO, 0o666, () => 0))
            },
          }
    case 6:
    case 7:
    case 8: {
      if (!canLock()) return call("close", fd)
      const operation = dice.rarely(20) ? dice.of(WRONG_OPERATIONS) : dice.of(OPERATIONS)
      return call("flock", fd, operation | (dice.rarely(2) ? Flock.NONBLOCK : 0))
    }
    case 9:
    case 10:
    case 11:
    case 12: {
      if (!canLock()) return call("close", fd)
      const isWrong = dice.rarely(30)
      return call(
        "lock",
        fd,
        isWrong ? dice.of(WRONG_NUMBERS) : dice.of(COMMANDS),
        dice.rarely(40) ? dice.of(WRONG_NUMBERS) : dice.of(MODES),
        dice.rarely(40)
          ? dice.of(WRONG_NUMBERS)
          : dice.of([Whence.SET, Whence.SET, Whence.CUR, Whence.END]),
        dice.rarely(40) ? dice.of([-10, NO_END, NO_END - 1]) : dice.of(PLACES),
        dice.of(LENGTHS),
        dice.rarely(40) ? GUEST_PAGES * PAGE - 23 : OUT,
      )
    }
    case 13:
      return call("close", fd)
    default:
      return stepOf(dice, side, slot, index)
  }
}
export const SHARED: Subject = { habitsOf, choose, failsLate: true }
