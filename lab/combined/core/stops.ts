/**
 * A Worker that ends in the middle of one of the five calls, tried at every single step. Another Worker then takes the
 * lock over and undoes or finishes the change. The tables must be as before the call or as after it, and whole.
 */
import { Open, Signal } from "../../abi/wire.ts"
import { DentryField as D, END, Head, InodeField as I } from "../../files/src/shared/layout.ts"
import { Disposition } from "../kernel/kernel.ts"
import { DupFlag, FOLLOW, general, STAT_BYTES, type Version } from "./five.ts"
import { Hand } from "./cases.ts"
import { AT_CWD, broken, clock, copyOf, differences, LONG, newWorker, OTHER, restore, type Tables, tablesOf, WORKER, type World } from "./world.ts"

class Stopped extends Error {}
const [ROOT, OWNER, GROUP, STRANGER] = [0, 1, 2, 3] as const
const create = { flags: Open.CREAT, write: true } as const
/** When the tables are made, and when the call comes. Far enough apart for both words of a time to differ. */
const THEN = 1_700_000_000_000
const NOW = THEN + 1_000_000_001

interface Stop {
  prepare?(h: Hand): void
  call(h: Hand): unknown
  /** It is several changes, each whole in itself. Then the tables only have to be right. */
  readonly several?: boolean
  /** Every version may leave this to the general code. The others it has to do itself, or this test would not try it. */
  readonly rare?: boolean
  /** It changes nothing in the tables. */
  readonly quiet?: boolean
}
/** As right after a commit: nothing is on the lists of what the disk lacks. Only where nothing was removed before. */
function allWritten({ words, at }: World): void {
  const w = words.subarray(at.base)
  const empty = (head: number, table: number, size: number, next: number): void => {
    for (let row = w[head]!; row !== END; ) {
      const word = table + row * size + next
      row = w[word]!
      w[word] = 0
    }
    w[head] = END
  }
  empty(Head.DIRTY_INODES, at.inode, I.WORDS, I.DIRTY)
  empty(Head.DIRTY_DENTRIES, at.dentry, D.WORDS, D.DIRTY)
}
const stops: Readonly<Record<string, Stop>> = {
  "open a file": { call: (h) => h.as(OWNER).open("/home/u/file") },
  "open a file for writing, through links": { call: (h) => h.as(OWNER).open("/homel/pub/../file", { write: true, flags: Open.CLOEXEC }) },
  "open a directory": { call: (h) => h.open("/etc") },
  "open a device": { call: (h) => h.open("/dev/null") },
  "open a program of the image": { call: (h) => h.open("/bin/tool") },
  "open what is there with O_CREAT": { call: (h) => h.open("/open/a", create) },
  "make a file": { call: (h) => h.as(OWNER).open("fresh", create) },
  "make a file when the disk has everything": { prepare: (h) => allWritten(h.world), call: (h) => h.as(OWNER).open("fresh", create) },
  "make a file through a link": { call: (h) => h.as(OWNER).open("new", create), rare: true },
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
    call: (h) => h.as(OWNER).open("/open/empty/x", { ...create, flags: Open.CREAT | Open.TRUNC | Open.CLOEXEC }),
  },
  "make a file with a long name": { call: (h) => h.as(OWNER).open(`${LONG}2`, create), rare: true },
  "empty a file": { call: (h) => h.open("/home/u/file", { flags: Open.TRUNC, write: true }), rare: true },
  "make a program of the image writable": { call: (h) => h.open("/bin/tool", { write: true }), several: true, rare: true },
  "dup": { prepare: (h) => void h.open("/etc"), call: (h) => h.world.five.dup(0, 5, DupFlag.CLOEXEC) },
  "dup onto one that is open elsewhere": {
    prepare: (h) => { h.open("/etc"); h.open("/open/a"); h.world.five.dup(1, 2, 0) },
    call: (h) => h.world.five.dup(0, 1, DupFlag.EXACT),
  },
  "dup onto the last of a file": { prepare: (h) => void [h.open("/etc"), h.open("/open/a")], call: (h) => h.world.five.dup(0, 1, DupFlag.EXACT), rare: true },
  "dup onto the last of an unlinked file": {
    prepare: (h) => { h.open("/etc"); h.open("/open/a"); h.unlink("/open/a") },
    call: (h) => h.world.five.dup(0, 1, DupFlag.EXACT),
    rare: true,
  },
  "close one of two": { prepare: (h) => { h.open("/etc"); h.world.five.dup(0, 1, 0) }, call: (h) => h.world.five.close(0) },
  "close the last": { prepare: (h) => void h.open("/open/a"), call: (h) => h.world.five.close(0) },
  "close the last of an unlinked file": { prepare: (h) => { h.open("/home/u/file"); h.unlink("/home/u/file") }, call: (h) => h.world.five.close(0), rare: true },
  "close the end of a pipe": { prepare: (h) => void h.world.calls.pipe(h.task, 0), call: (h) => h.world.five.close(1), rare: true },
  "stat": { call: (h) => h.as(GROUP).stat("/homel/file"), quiet: true },
  "stat in vain": { call: (h) => h.as(STRANGER).stat("/homel/file"), quiet: true },
  "block a signal": { call: (h) => h.mask(0, 2n) },
  "let one signal in and block another": { prepare: (h) => void h.mask(0, 2n), call: (h) => h.mask(2, 4n) },
  "uncover one that is handled": {
    prepare: (h) => { h.mask(0, 2n); h.world.kernel.dispose(h.task.slot, Signal.INT, Disposition.Handle, false); h.world.kernel.kill(h.task.pid, Signal.INT) },
    call: (h) => h.mask(1, 2n),
    rare: true,
  },
  "uncover one that is ignored": {
    prepare: (h) => { h.mask(0, 2n); h.world.kernel.kill(h.task.pid, Signal.INT); h.world.kernel.dispose(h.task.slot, Signal.INT, Disposition.Ignore, false) },
    call: (h) => h.mask(1, 2n),
    rare: true,
  },
  "uncover one that is deadly": { prepare: (h) => { h.mask(0, 2n); h.world.kernel.kill(h.task.pid, Signal.INT) }, call: (h) => h.mask(1, 2n), several: true, rare: true },
}

/** Paths that a Worker asks for again and again while others change them. */
const WATCHED = ["/home/u/file", "/homel/pub/../file", "/etc", "/dev/null", "/bin/tool", "/open/a", "/open/new", "/open/made-through-a-link", `/open/${LONG}2`, "/none", "/open/../l2"] as const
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
      seen.push(errno === 0 ? guest.bytes.slice(OUT_AT, OUT_AT + STAT_BYTES).join() : `errno ${errno}`)
    }
  }
  return seen.join("\n")
}

interface Tried { readonly steps: number; readonly old: number; readonly done: number; readonly bad: readonly string[] }

function tryAll(version: Version, name: string, durable: boolean): Tried {
  const { prepare, call, several = false, rare = false, quiet = false } = stops[name]!
  clock.now = THEN
  const hand = new Hand(general, durable)
  const { kernel: { memory }, at, tasks } = hand.world
  prepare?.(hand)
  hand.as(ROOT)
  const live = tablesOf(hand.world)
  const before = copyOf(live)
  clock.now = NOW
  // Whoever goes on: one with the version that is tried, which remembers what it saw, and one with the general code.
  const witness = newWorker(version, memory, at, OTHER, tasks)
  const judge = newWorker(general, memory, at, OTHER, tasks)
  let left = Infinity
  // A Worker that is ended leaves the tables as they are. One that throws may still tidy up, so what it left is kept.
  const relics: Tables[] = []
  let isGeneral = false
  const inGeneral = (): void => {
    isGeneral = true
    step()
  }
  const step = (): void => {
    if (left-- > 0) return
    if (relics.length === 0) relics.push(copyOf(live))
    throw new Stopped()
  }
  /** False when the call was over before step `at`. */
  const run = (steps: number): boolean => {
    restore(live, before)
    left = Infinity
    const doomed = newWorker(version, memory, at, WORKER, tasks, step, inGeneral)
    view(witness)
    left = steps
    relics.length = 0
    try {
      call(hand.with(doomed))
      return false
    } catch (error) {
      const [left] = relics
      if (!(error instanceof Stopped) || !left) throw error
      live.kernel.set(left.kernel)
      live.store.set(left.store)
      return true
    }
  }
  run(Infinity)
  const after = copyOf(live)
  const bad: string[] = []
  if (isGeneral && !rare && version !== general) bad.push(`${version.name}, ${name}: was left to the general code`)
  const count = { old: 0, done: 0 }
  let steps = 0
  for (; bad.length === 0 && run(steps); steps++) {
    const { lock } = judge.files
    if (lock.holder === WORKER + 1) {
      lock.takeOver()
      judge.files.mend()
      lock.drop()
    }
    const say = (text: string): void => void bad.push(`${version.name}, ${name}${durable ? " (on disk)" : ""}, stopped at step ${steps}: ${text}`)
    for (const text of broken(judge)) say(text)
    const isOld = differences(live, before, true).length === 0
    const isDone = differences(live, after, true).length === 0
    if (isOld) count.old++
    if (isDone) count.done++
    if (!isOld && !isDone && !several) for (const text of differences(live, before, true).concat("or", differences(live, after, true))) say(text)
    if (view(witness) !== view(judge)) say("another Worker remembers something that is not so")
  }
  if (steps === 0 && !quiet && bad.length === 0) bad.push(`${version.name}, ${name}: changed nothing`)
  return { steps, ...count, bad }
}

export interface StopResult { readonly steps: number; readonly bad: readonly string[]; readonly each: Readonly<Record<string, string>> }
export const STOPS: readonly string[] = Object.keys(stops)
export function stopEverywhere(version: Version, names: readonly string[]): StopResult {
  const each: Record<string, string> = {}
  const bad: string[] = []
  let steps = 0
  for (const name of names) for (const durable of [false, true]) {
    const tried = tryAll(version, name, durable)
    steps += tried.steps
    each[durable ? `${name} (on disk)` : name] = `${tried.steps} steps, ${tried.old} old, ${tried.done} done`
    bad.push(...tried.bad)
  }
  return { steps, bad, each }
}
