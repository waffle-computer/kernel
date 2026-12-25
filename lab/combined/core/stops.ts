/**
 * A Worker that ends in the middle of a call, tried at every single step. Another Worker then takes the
 * lock over and undoes or finishes the change. The tables must be as before the call or as after it, and whole.
 * The same is asked of a Worker that goes on after a call which was cut off, and there nobody else has to do anything. Its next
 * call finds nothing that the one before has noted in it.
 */
import { Open, Signal } from "../../../packages/waffle/kernel/core-ts/abi/wire.ts"
import { DiskState, Head } from "../../../packages/waffle/kernel/core-ts/files/src/shared/layout.ts"
import { OpenFlag, ROOT_INO } from "../../../packages/waffle/kernel/core-ts/files/src/store.ts"
import { Disposition } from "../../../packages/waffle/kernel/core-ts/combined/kernel/kernel.ts"
import {
  DupFlag,
  FOLLOW,
  STAT_BYTES,
} from "../../../packages/waffle/kernel/core-ts/combined/core/five.ts"
import { P, W } from "../../../packages/waffle/kernel/core-ts/combined/kernel/layout.ts"
import { Network } from "../../../packages/waffle/kernel/core-ts/terminals/kernel/rows.ts"
import type { RustCore } from "../../../packages/waffle/kernel/core/core.ts"
import { Hand } from "./cases.ts"
import {
  allWritten,
  AT_CWD,
  broken,
  clock,
  copyInto,
  copyOf,
  differences,
  LONG,
  newWorker,
  OTHER,
  restore,
  type Tables,
  tablesOf,
  WORKER,
  type World,
} from "./world.ts"

class Stopped extends Error {}
/** What becomes of the Worker whose call is cut off. */
export const Fate = { ENDS: "ends", GOES_ON: "goes on" } as const
export type Fate = (typeof Fate)[keyof typeof Fate]
const [ROOT, OWNER, GROUP, STRANGER] = [0, 1, 2, 3] as const
const create = { flags: Open.CREAT, write: true } as const
/** When the tables are made, and when the call comes. Far enough apart for both words of a time to differ. */
const THEN = 1_700_000_000_000
const NOW = THEN + 1_000_000_001

export interface Stop {
  prepare?(h: Hand): void
  call(h: Hand): unknown
  /** It is several changes, each whole in itself. Then the tables only have to be right. */
  readonly several?: boolean
  /** It changes nothing in the tables. */
  readonly quiet?: boolean
  /** Within one page a write changes the bytes in place, so of a write that was cut short some bytes may be there. */
  readonly inPlace?: boolean
  /** It wakes somebody when the change is done. Of a Worker that is lost before that, whoever buries it wakes everybody, and nobody buries it here. */
  readonly wakes?: boolean
  /** The number of the one that ends, when it isn't a Worker for programs. */
  readonly worker?: number
  /** What is still to be done after one that goes on, before the tables are right. */
  finish?(judge: World): void
}
const isPage = (text: string): boolean => /^page \d/.test(text)
const WAKE_WORDS = [W.Wake, W.Woken, W.Woken + 1].map((field) => OTHER * W.WORDS + field)
/** The page sleeps on this word until somebody begins or ends to listen. */
const LISTENERS = `network and apps 0, word ${Network.Listeners}`
const WAKES = new RegExp(
  `^(process \\d+, word ${P.Wake}|workers and blocks 0, word (${WAKE_WORDS.join("|")})|${LISTENERS}): `,
)
/** A word that only says that a process of Worker `OTHER` was woken, or that Worker. */
export const isWake = (text: string): boolean => WAKES.test(text)
/** Which wake words are not as before. How often somebody was woken makes no difference. */
const wokenIn = (now: Tables, before: Tables): readonly string[] =>
  differences(now, before, true)
    .filter(isWake)
    .map((text) => text.slice(0, text.indexOf(": ")))
/** First the change, then the file that nobody has any more is freed, in steps. */
const AND_FREED = true
const stops: Readonly<Record<string, Stop>> = {
  "open a file": { call: (h) => h.as(OWNER).open("/home/u/file") },
  "open a file for writing, through links": {
    call: (h) => h.as(OWNER).open("/homel/pub/../file", { write: true, flags: Open.CLOEXEC }),
  },
  "open a directory": { call: (h) => h.open("/etc") },
  "open a device": { call: (h) => h.open("/dev/null") },
  "open a program of the image": { call: (h) => h.open("/bin/tool") },
  "open what is there with O_CREAT": { call: (h) => h.open("/open/a", create) },
  "make a file": { call: (h) => h.as(OWNER).open("fresh", create) },
  "make a file when the disk has everything": {
    prepare: (h) => allWritten(h.world),
    call: (h) => h.as(OWNER).open("fresh", create),
  },
  "make a file while the disk Worker sleeps": {
    prepare: ({ world: { files } }) => void (files.w[Head.DISK_IDLE] = DiskState.IDLE),
    call: (h) => h.as(OWNER).open("fresh", create),
    several: true,
  },
  "make a file through a link": { call: (h) => h.as(OWNER).open("new", create) },
  // Of two, so that the lists of free rows go on behind the one that is taken.
  "make the first file of a directory, where others were": {
    prepare: (h) => {
      h.root("mkdir", (calls) => calls.mkdir(h.task, AT_CWD, "/open/empty", 0o777))
      h.chmod("/open/empty", 0o777)
      for (const name of ["went", "too"]) {
        h.open(`/open/${name}`, create)
        h.world.five.close(0)
      }
      for (const name of ["went", "too"]) h.unlink(`/open/${name}`)
    },
    call: (h) =>
      h
        .as(OWNER)
        .open("/open/empty/x", { ...create, flags: Open.CREAT | Open.TRUNC | Open.CLOEXEC }),
  },
  "make a file with a long name": { call: (h) => h.as(OWNER).open(`${LONG}2`, create) },
  "empty a file": { call: (h) => h.open("/home/u/file", { flags: Open.TRUNC, write: true }) },
  "make a program of the image writable": {
    call: (h) => h.open("/bin/tool", { write: true }),
    several: true,
  },
  "make a directory": { call: (h) => h.world.calls.mkdir(h.task, AT_CWD, "/open/more", 0o755) },
  "remove a directory": {
    prepare: (h) => h.root("mkdir", (calls) => calls.mkdir(h.task, AT_CWD, "/open/more", 0o755)),
    call: (h) => h.world.calls.rmdir(h.task, AT_CWD, "/open/more"),
    several: true,
  },
  "make a link": { call: (h) => h.world.calls.symlink(h.task, LONG, AT_CWD, "/open/link") },
  "remove a link": { call: (h) => h.world.calls.unlink(h.task, AT_CWD, "/l1"), several: true },
  "give a file another name": {
    call: (h) =>
      h.world.calls.link(h.task, AT_CWD, "/home/u/file", false, AT_CWD, `/open/${LONG}2`),
  },
  "remove a file": {
    call: (h) => h.world.calls.unlink(h.task, AT_CWD, "/home/u/file"),
    several: true,
  },
  "rename a directory": {
    call: (h) => h.world.calls.rename(h.task, AT_CWD, "/open/d", AT_CWD, "/home/u/d"),
  },
  "rename a directory when the disk has everything": {
    prepare: (h) => allWritten(h.world),
    call: (h) => h.world.calls.rename(h.task, AT_CWD, "/open/d", AT_CWD, "/home/u/d"),
  },
  "rename a file onto another": {
    call: (h) => h.world.calls.rename(h.task, AT_CWD, "/open/a", AT_CWD, "/open/b"),
    several: true,
  },
  "shut a directory": { call: (h) => h.world.calls.chmod(h.task, AT_CWD, "/home/u", true, 0o700) },
  "set the times of a file": {
    prepare: (h) => void h.open("/open/a", { write: true }),
    call: (h) => h.world.calls.setTimes(h.task, 0, 5n, undefined),
  },
  dup: {
    prepare: (h) => void h.open("/etc"),
    call: (h) => h.world.five.dup(0, 5, DupFlag.CLOEXEC),
  },
  "dup onto one that is open elsewhere": {
    prepare: (h) => {
      h.open("/etc")
      h.open("/open/a")
      h.world.five.dup(1, 2, 0)
    },
    call: (h) => h.world.five.dup(0, 1, DupFlag.EXACT),
  },
  "dup onto the last of a file": {
    prepare: (h) => void [h.open("/etc"), h.open("/open/a")],
    call: (h) => h.world.five.dup(0, 1, DupFlag.EXACT),
  },
  "dup onto the last of an unlinked file": {
    prepare: (h) => {
      h.open("/etc")
      h.open("/open/a")
      h.unlink("/open/a")
    },
    call: (h) => h.world.five.dup(0, 1, DupFlag.EXACT),
    several: AND_FREED,
  },
  "close one of two": {
    prepare: (h) => {
      h.open("/etc")
      h.world.five.dup(0, 1, 0)
    },
    call: (h) => h.world.five.close(0),
  },
  "close the last": { prepare: (h) => void h.open("/open/a"), call: (h) => h.world.five.close(0) },
  "close the last of an unlinked file": {
    prepare: (h) => {
      h.open("/home/u/file")
      h.unlink("/home/u/file")
    },
    call: (h) => h.world.five.close(0),
    several: AND_FREED,
  },
  // It has no inode. Its number, cut down to the rows of the table, is that of `/home/u`.
  "close the last of a file in /proc": {
    prepare: (h) => {
      h.addProc()
      h.open("/home/u")
      h.open("/proc/uptime")
    },
    call: (h) => h.world.five.close(1),
    several: true,
  },
  "close the end of a pipe": {
    prepare: (h) => void h.world.calls.pipe(h.task, 0),
    call: (h) => h.world.five.close(1),
    several: true,
  },
  stat: { call: (h) => h.as(GROUP).stat("/homel/file"), quiet: true },
  "stat in vain": { call: (h) => h.as(STRANGER).stat("/homel/file"), quiet: true },
  "block a signal": { call: (h) => h.mask(0, 2n) },
  "let one signal in and block another": {
    prepare: (h) => void h.mask(0, 2n),
    call: (h) => h.mask(2, 4n),
  },
  "uncover one that is handled": {
    prepare: (h) => {
      h.mask(0, 2n)
      h.world.kernel.dispose(h.task.slot, Signal.INT, Disposition.Handle, false)
      h.world.kernel.kill(h.task.pid, Signal.INT)
    },
    call: (h) => h.mask(1, 2n),
  },
  "uncover one that is ignored": {
    prepare: (h) => {
      h.mask(0, 2n)
      h.world.kernel.kill(h.task.pid, Signal.INT)
      h.world.kernel.dispose(h.task.slot, Signal.INT, Disposition.Ignore, false)
    },
    call: (h) => h.mask(1, 2n),
  },
  "uncover one that is deadly": {
    prepare: (h) => {
      h.mask(0, 2n)
      h.world.kernel.kill(h.task.pid, Signal.INT)
    },
    call: (h) => h.mask(1, 2n),
    several: true,
  },
}

/** Paths that a Worker asks for again and again while others change them. */
const WATCHED = [
  "/home/u/file",
  "/homel/pub/../file",
  "/etc",
  "/dev/null",
  "/bin/tool",
  "/open/a",
  "/open/new",
  "/open/made-through-a-link",
  `/open/${LONG}2`,
  "/none",
  "/open/../l2",
] as const
const PATH_AT = 1024
const OUT_AT = 8192
/** What stat says about all of them, for the owner and for a stranger. */
function view({ five, guest, seat, tasks }: World): string {
  const seen: string[] = []
  for (const user of [OWNER, STRANGER]) {
    seat.proc = tasks[user]!
    for (const path of WATCHED) {
      for (let i = 0; i < path.length; i++) guest.bytes[PATH_AT + i] = path.charCodeAt(i)
      const errno = five.stat(AT_CWD, FOLLOW, PATH_AT, path.length, OUT_AT, STAT_BYTES)
      seen.push(
        errno === 0 ? guest.bytes.slice(OUT_AT, OUT_AT + STAT_BYTES).join() : `errno ${errno}`,
      )
    }
  }
  return seen.join("\n")
}

interface Tried {
  readonly steps: number
  readonly old: number
  readonly done: number
  readonly bad: readonly string[]
}

/** Takes the lock from the lost Worker, takes back what it left, and gives the lock back. A test puts the Rust version here, see `packages/waffle/tests/kernel/core/second-module.ts`. */
export const repair = {
  with: ({ files }: World, gone: number): void => {
    if (!files.lock.takeOver(gone + 1)) return
    files.mend()
    files.lock.drop()
  },
}
/** What the disk Worker has to save. */
const isListed = (now: Tables, before: Tables): boolean =>
  [Head.DIRTY_INODES, Head.DIRTY_DENTRIES, Head.DIRTY_PAGES].some(
    (list) => now.store[list] !== before.store[list],
  )
/** As the host of a Worker does when a program comes back with an error. */
export function abandonCall({ files, kernel }: World): void {
  ;(kernel.core as RustCore | undefined)?.abandon()
  kernel.abandon()
  files.closeKept()
}
/** `look` answers what else is wrong with the tables. */
export function tryAll(
  name: string,
  {
    prepare,
    call,
    several = false,
    quiet = false,
    inPlace = false,
    wakes = false,
    worker = WORKER,
    finish,
  }: Stop,
  durable: boolean,
  fate: Fate = Fate.ENDS,
  look: (world: World) => readonly string[] = () => [],
): Tried {
  clock.now = THEN
  const hand = new Hand(durable)
  const {
    kernel: { memory },
    at,
    tasks,
  } = hand.world
  const goesOn = fate === Fate.GOES_ON
  // For the next call of a Worker that goes on. It closes the last of a file, and that is a change of both kernel and files. It
  // comes before `prepare`, which may leave a free row for the call.
  const next = goesOn ? hand.as(GROUP).open("/etc/passwd") : 0
  if (next < 0) throw new Error(`the file for the next call: ${next}`)
  // And a handle that TypeScript lets go of. It is another Worker's, so nobody misses a row for it.
  const handle = goesOn
    ? newWorker(memory, at, OTHER, tasks).files.open(ROOT_INO, "/etc/passwd", OpenFlag.READ, 0)
    : 0
  if (handle < 0) throw new Error(`the handle for the next call: ${handle}`)
  hand.as(ROOT)
  prepare?.(hand)
  hand.as(ROOT)
  const live = tablesOf(hand.world)
  const before = copyOf(live)
  clock.now = NOW
  // Whoever goes on: one that remembers what it saw, and one that is asked only after the call.
  const witness = newWorker(memory, at, OTHER, tasks)
  const judge = newWorker(memory, at, OTHER, tasks)
  let left = Infinity
  let doomed = hand.world
  // A Worker that is ended leaves the tables as they are. One that throws may still tidy up, so what it left is kept.
  const relic = copyOf(before)
  let isLeft = false
  const step = (): void => {
    if (left-- > 0) return
    // It tidies up, and that isn't cut off once more.
    if (goesOn && left < -1) return
    if (!isLeft) copyInto(relic, live)
    isLeft = true
    throw new Stopped()
  }
  /** False when the call was over before step `at`. */
  const run = (steps: number): boolean => {
    restore(live, before)
    left = Infinity
    doomed = newWorker(memory, at, worker, tasks, step)
    view(witness)
    left = steps
    isLeft = false
    try {
      call(hand.with(doomed))
      return false
    } catch (error) {
      if (!(error instanceof Stopped) || !isLeft) throw error
      if (goesOn) abandonCall(doomed)
      else copyInto(live, relic)
      return true
    }
  }
  /** What is wrong once the Worker that goes on has made one more call. */
  const nextCall = (): readonly string[] => {
    left = Infinity
    doomed.kernel.close(tasks[GROUP]!.slot, next)
    // The core in Rust makes that change by itself. What TypeScript has noted shows only when it closes something too.
    doomed.kernel.update(() => doomed.files.release(handle))
    const wrong = broken(judge, judge.files.orphansOf(OTHER))
    return view(doomed) === view(judge)
      ? wrong
      : wrong.concat("it remembers something that is not so")
  }
  run(Infinity)
  const after = copyOf(live)
  const bad: string[] = []
  const count = { old: 0, done: 0 }
  let steps = 0
  for (; bad.length === 0 && run(steps); steps++) {
    const say = (text: string): void =>
      void bad.push(`${name}${durable ? " (on disk)" : ""}, stopped at step ${steps}: ${text}`)
    if (goesOn && judge.files.lock.holder !== 0) say("nobody else gets the lock")
    if (judge.files.lock.holder === worker + 1) repair.with(judge, worker)
    else finish?.(judge)
    // TypeScript opens a file for a call that names it, and may have ended before it could close that. The page does the same.
    for (const handle of judge.files.orphansOf(worker)) judge.files.close(handle)
    const theirs = judge.files.orphansOf(OTHER)
    for (const text of broken(judge, theirs).concat(look(judge))) say(text)
    // One that goes on wakes whoever its change was going to wake, also when the change is taken back. They look, and sleep again.
    const wakesInVain = goesOn && wakes
    const notOld = differences(live, before, true).filter(
      (text) => (!inPlace || !isPage(text)) && (!wakesInVain || !isWake(text)),
    )
    const notDone = differences(live, after, true).filter((text) => !wakes || !isWake(text))
    const isOld = notOld.length === 0
    const isDone = notDone.length === 0
    if (isOld) count.old++
    if (isDone) count.done++
    if (!isOld && !isDone && !several) for (const text of notOld.concat("or", notDone)) say(text)
    if (goesOn && isDone && !isOld && !several) {
      const woken = new Set(wokenIn(live, before))
      for (const word of wokenIn(after, before))
        if (!woken.has(word)) say(`nobody is woken: ${word}`)
    }
    if (view(witness) !== view(judge)) say("another Worker remembers something that is not so")
    if (
      before.store[Head.DISK_IDLE] === DiskState.IDLE &&
      live.store[Head.DISK_IDLE] === DiskState.IDLE &&
      isListed(live, before)
    )
      say("the disk Worker sleeps on")
    if (goesOn) for (const text of nextCall()) say(`after its next call, ${text}`)
  }
  if (
    durable &&
    after.store[Head.CHANGES] === before.store[Head.CHANGES] &&
    isListed(after, before)
  )
    bad.push(`${name}: the disk does not hear of it`)
  if (steps === 0 && !quiet && bad.length === 0) bad.push(`${name}: changed nothing`)
  return { steps, ...count, bad }
}

export interface StopResult {
  readonly steps: number
  readonly bad: readonly string[]
  readonly each: Readonly<Record<string, string>>
}
export const STOPS: readonly string[] = Object.keys(stops)
export function stopEverywhere(names: readonly string[], fate: Fate = Fate.ENDS): StopResult {
  const each: Record<string, string> = {}
  const bad: string[] = []
  let steps = 0
  for (const name of names)
    for (const durable of [false, true]) {
      const tried = tryAll(name, stops[name]!, durable, fate)
      steps += tried.steps
      each[durable ? `${name} (on disk)` : name] =
        `${tried.steps} steps, ${tried.old} old, ${tried.done} done`
      bad.push(...tried.bad)
    }
  return { steps, bad, each }
}
