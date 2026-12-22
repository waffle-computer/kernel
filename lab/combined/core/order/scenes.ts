/**
 * One Worker changes a file as fast as it can, and others ask `stat` about it at the same time. Every change leaves a
 * state that can be recognised: all three times of a file say the same, and for a new file its mode says it too. So an
 * answer that is put together from two states shows. The number of the change is told as well: whoever sees the same even
 * number before and after an answer knows what the answer has to be.
 */
import { Access, ENOENT, Open, Whence } from "../../../abi/wire.ts"
import { nsOf } from "../../../files/src/time.ts"
import { AT_CWD, clock, type World } from "../world.ts"
import { FOLLOW, STAT_BYTES } from "../five.ts"

/** The clock of the changing Worker starts here and goes on by a millisecond with each change, because "status changed" never goes back. */
export const EPOCH = 1_700_000_000_000
export const STATES = 64
export const state = (change: number): number => change % STATES
const PRIVATE = 0o600
const NS_PER_MS = 1_000_000n
const PATH_AT = 1024
const OUT_AT = 8192
const READ = 0x2
const WRITE = 0x40
/** Where `stat` puts what is looked at here. */
const Out = { LINKS: 24, ACCESSED: 40, MODIFIED: 48, CHANGED: 56, MODE: 68, UID: 72 } as const

/** Calls with a path, as a program makes them. */
export class Hand {
  constructor(readonly world: World) {}
  private put(path: string): void {
    const { bytes } = this.world.guest
    for (let i = 0; i < path.length; i++) bytes[PATH_AT + i] = path.charCodeAt(i)
  }
  open(path: string, flags: number, mode: number): number {
    this.put(path)
    const errno = this.world.five.open(AT_CWD, FOLLOW, PATH_AT, path.length, flags, flags === 0 ? READ : WRITE, 0, mode, OUT_AT)
    return errno === 0 ? this.world.guest.view.getInt32(OUT_AT, true) : -errno
  }
  stat(path: string): number {
    this.put(path)
    return this.world.five.stat(AT_CWD, FOLLOW, PATH_AT, path.length, OUT_AT, STAT_BYTES)
  }
  private time(at: number): number {
    return Number(this.world.guest.view.getBigUint64(OUT_AT + at, true) / NS_PER_MS) - EPOCH
  }
  /** The state that all times say, or undefined when they say different ones. */
  timed(): number | undefined {
    const first = this.time(Out.ACCESSED)
    return first === this.time(Out.MODIFIED) && first === this.time(Out.CHANGED) ? state(first) : undefined
  }
  /** The state that a new file is from, or undefined when it is not a whole one. */
  made(): number | undefined {
    const { view } = this.world.guest
    const mode = view.getUint32(OUT_AT + Out.MODE, true)
    const isWhole = (mode & ~(STATES - 1)) === PRIVATE && view.getUint32(OUT_AT + Out.LINKS, true) === 1 && view.getUint32(OUT_AT + Out.UID, true) === 0
    return isWhole && this.timed() === mode - PRIVATE ? mode - PRIVATE : undefined
  }
}

export const TORN = "torn"
export interface Scene {
  /** What is there before the first change. */
  prepare(hand: Hand): void
  /** The change with this number. It throws when a call fails. */
  change(hand: Hand, number: number): void
  /** Ask, and say what was seen: a state, an errno below 0, or `TORN`. */
  look(hand: Hand): number | typeof TORN
  /** What has to be seen after this change and before the next. */
  after(number: number): number
}
function must(what: string, result: number): number {
  if (result < 0) throw new Error(`${what}: ${result}`)
  return result
}
function make(hand: Hand, path: string, number: number): void {
  clock.now = EPOCH + number
  const fd = must("make a file", hand.open(path, Open.CREAT | Open.EXCL, PRIVATE | state(number)))
  must("close it", -hand.world.five.close(fd))
}
function seen(hand: Hand, path: string, read: () => number | undefined): number | typeof TORN {
  const errno = hand.stat(path)
  return errno === 0 ? (read() ?? TORN) : -errno
}
const [IT, NEXT, AWAY] = ["/open/it", "/open/next", "/open/away"]
/** So far that nobody reads from one state's place into the next. The file is not longer than the store allows. */
const FAR = 2 ** 26
const Shared = { STORED: 0, IMAGE: 1 } as const
/** A descriptor that two processes have: one seeks and the others read, and no seek may be lost. */
function seeks(fd: number): Scene {
  return {
    prepare({ world: { calls, tasks } }) {
      const [task] = tasks
      const made = calls.open(task!, AT_CWD, IT, true, Open.CREAT, Access.READ | Access.WRITE, 0, PRIVATE)
      must("make it long", calls.truncate(task!, must("open", made), STATES * FAR))
      must("open the other", calls.open(task!, AT_CWD, "/bin/tool", true, 0, Access.READ, 0, 0))
      for (const one of Object.values(Shared)) must("share it", calls.dup(task!, one, 0, false, false))
    },
    change({ world: { calls, tasks } }, number) {
      must("seek", calls.seek(tasks[0]!, fd, state(number) * FAR, Whence.SET))
    },
    look({ world: { calls, tasks } }) {
      must("read", calls.read(tasks[0]!, fd, new Uint8Array(1)))
      return Math.floor(calls.seek(tasks[0]!, fd, 0, Whence.CUR) / FAR)
    },
    after: state,
  }
}
export const SCENES: Readonly<Record<string, Scene>> = {
  /** The inode changes, and its name stays. */
  times: {
    prepare: (hand) => make(hand, IT, 0),
    change({ world: { calls, tasks } }, number) {
      clock.now = EPOCH + number
      must("set the times", calls.setTimes(tasks[0]!, 0, nsOf(clock.now), nsOf(clock.now)))
    },
    look: (hand) => seen(hand, IT, () => hand.timed()),
    after: state,
  },
  /** The name comes and goes, and the inode stays. */
  names: {
    prepare: (hand) => make(hand, IT, 0),
    change({ world: { calls, tasks } }, number) {
      const [from, to] = number % 2 === 0 ? [AWAY, IT] : [IT, AWAY]
      must("rename", calls.rename(tasks[0]!, AT_CWD, from, AT_CWD, to))
    },
    look: (hand) => seen(hand, IT, () => 0),
    after: (number) => (number % 2 === 0 ? 0 : -ENOENT),
  },
  /** The name leads to a new file each time, whose inode was that of an older one. */
  files: {
    prepare: (hand) => make(hand, IT, 0),
    change(hand, number) {
      const { calls, tasks } = hand.world
      make(hand, NEXT, number)
      must("rename", calls.rename(tasks[0]!, AT_CWD, NEXT, AT_CWD, IT))
    },
    look: (hand) => seen(hand, IT, () => hand.made()),
    after: state,
  },
  /** A new file under a name that had none, and then none again. */
  births: {
    prepare: (hand) => make(hand, IT, 0),
    change(hand, number) {
      const { calls, tasks } = hand.world
      if (number % 2 === 0) make(hand, IT, number)
      else must("unlink", calls.unlink(tasks[0]!, AT_CWD, IT))
    },
    look: (hand) => seen(hand, IT, () => hand.made()),
    after: (number) => (number % 2 === 0 ? state(number) : -ENOENT),
  },
  "seeks in a file": seeks(Shared.STORED),
  "seeks in a file of the image": seeks(Shared.IMAGE),
}
