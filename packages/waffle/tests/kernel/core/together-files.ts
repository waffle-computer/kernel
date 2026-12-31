/** Random programs that work with files and names, for `together.ts`. */
import { FILES as recorded } from "./answers/together.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { STATFS_BYTES } from "../../../kernel/abi/room.ts"
import { FdFlag, FT_DIR, Open, SetTime, Whence } from "../../../kernel/abi/wire.ts"
import { FIRST_VOLUME } from "../../../kernel/tables/store.ts"
import { FILE_PATH_ONLY, isStored, F, P } from "../../../kernel/tables/layout.ts"
import { FileSystem, FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { Callers, type Seen } from "../callers.ts"
import { Ended, Program } from "../compare/program.ts"
import { AT_CWD, idle, LONG, newProgramMemory, newWorkerWith, type World } from "../world.ts"
import type { Dice } from "./dice.ts"
import {
  BUFFER,
  FILE_WRITE,
  GUEST_PAGES,
  type Habits,
  IOVS,
  OUT,
  PAGE,
  PATH,
  type Side,
  type Step,
  type Subject,
} from "./together.ts"
import { type Answering, choiceFor } from "./version.ts"

/** Rights of a descriptor. */
const [READS, WRITES] = [0x2, 0x40] as const
/** Pages of the store. A file has the first ones in its row, then come a page of the map and a page of such pages. */
const FILE_PAGE = 4096
const FIRST_MAP = 7 * FILE_PAGE
const SECOND_MAP = (7 + 1024) * FILE_PAGE
const PLACES = [
  0,
  1,
  100,
  FILE_PAGE - 1,
  FILE_PAGE,
  FILE_PAGE + 1,
  3 * FILE_PAGE,
  9000,
  FIRST_MAP - 1,
  FIRST_MAP,
  FIRST_MAP + 5000,
  SECOND_MAP - 10,
  SECOND_MAP + 5000,
] as const
/** Around each border. What is longer than 8 KiB doesn't fit on the stage, so it is written in another way. */
const LENGTHS = [
  0, 1, 5, 63, 64, 65, 100, 1000, 4095, 4096, 4097, 5000, 8191, 8192, 8193, 20_000, 70_000,
] as const
const MOST_RUNNERS = 7
const DIRECTORIES = [
  "",
  "",
  "/",
  "/open/",
  "/open/d/",
  "/open//d/../",
  "/home/u/",
  "/homel/",
  "/homel/pub/../",
  "/up/",
  "/etc/",
  "/dev/",
  "/search/",
  "/list/",
  "../",
  "./",
  "/open/more/",
  "/none/",
  "/open/a/",
  "/loop1/",
] as const
const NAMES = [
  "a",
  "a",
  "b",
  "file",
  "passwd",
  "new",
  "new-one",
  "fresh",
  "made-through-a-link",
  "slash",
  "self",
  "secret",
  "known",
  "seen",
  "null",
  "more",
  "d",
  "e",
  "l1",
  "l2",
  "loop1",
  "chain39",
  "chain40",
  "nowhere",
  "up",
  "homel",
  LONG,
  `${LONG}2`,
  "x".repeat(255),
  "x".repeat(256),
  ".",
  "..",
  "",
] as const
const LINKS = [
  "/open/a",
  "a",
  "../etc/passwd",
  "/open/more/x",
  "d/../new-one",
  `${"./".repeat(1500)}a`,
  "/open/",
  "",
] as const

function pathFrom(dice: Dice): string {
  if (dice.rarely(60)) return ""
  if (dice.rarely(60)) return `${"/open/.".repeat(600)}`
  return dice.of(DIRECTORIES) + dice.of(NAMES) + (dice.rarely(12) ? "/" : "")
}
function flagsFrom(dice: Dice): number {
  const some = [
    [Open.CREAT, 2],
    [Open.EXCL, 12],
    [Open.TRUNC, 4],
    [Open.DIRECTORY, 12],
    [Open.CLOEXEC, 6],
    [Open.PATH, 16],
  ] as const
  return some.reduce((flags, [flag, often]) => (dice.rarely(often) ? flags | flag : flags), 0)
}

/** Memory that a step fills before its call. */
type Fill = (bytes: Uint8Array, view: DataView) => void
const putText =
  (text: string): Fill =>
  (bytes) => {
    for (let i = 0; i < text.length; i++) bytes[PATH + i] = text.charCodeAt(i)
  }
/** What a step is made of. All dice are thrown before the step, which both systems then make. */
interface Now {
  readonly dice: Dice
  readonly side: Side
  readonly slot: number
  readonly index: number
  readonly fd: number
  readonly directory: number
  readonly path: string
}
type Make = (now: Now) => Step
/** The program calls. */
function call(
  { slot }: Now,
  name: Parameters<Side["call"]>[1],
  args: readonly number[],
  about = "",
  fill?: Fill,
): Step {
  return {
    text: `${name}(${args.join()}) ${about}`,
    run: (at) => {
      const { buffer } = at.runners.get(slot)!.place.memory!
      fill?.(new Uint8Array(buffer), new DataView(buffer))
      return at.call(slot, name, args, about)
    },
  }
}
/** Of a text that is empty and a descriptor that is not open, Rust tells the first, as Linux does, and TypeScript the second. */
const directoryFor = ({ directory }: Now, ...texts: readonly string[]): number =>
  texts.includes("") ? AT_CWD : directory
/** What a program would be told now. */
interface Look {
  readonly by: Callers
  readonly task: Task
  /** Pages that are free in the volume of an open file. */
  roomOf(fd: number): number
}
/**
 * The same Worker on a copy of the tables. A program that looks can ask the disk for a name or take an answer that another call
 * waits for. Nothing of that may come into the system, because then its next steps would be others.
 */
class CopiedWorker {
  private readonly memory: SharedArrayBuffer
  private readonly own = newProgramMemory()
  private program: Program | undefined
  constructor(
    private readonly choice: Answering,
    private readonly at: World["at"],
  ) {
    this.memory = choice.tables(at)
  }
  look({ kernel }: World, { slot, pid, home, thread, threaded }: Task): Look {
    const { base, bytes } = this.at
    const end = base * Int32Array.BYTES_PER_ELEMENT + bytes
    new Uint8Array(this.memory, 0, end).set(new Uint8Array(kernel.memory, 0, end))
    const task = makeTask(slot, pid, home, thread)
    task.threaded = threaded
    const program = this.programFor(task)
    const by = new Callers(program.world, program)
    const roomOf = (fd: number): number => {
      const errno = by.call(task, "fd_statfs", fd, STATFS_BYTES)
      if (errno !== 0) throw new Error(`no room of descriptor ${fd}: ${errno}`)
      const FREE = 16
      return Number(new DataView(program.memory.buffer).getBigUint64(program.out + FREE, true))
    }
    return { by, task, roomOf }
  }
  private programFor(task: Task): Program {
    if (this.program) return this.program
    const { choice, memory, at, own } = this
    const given = [undefined, idle, undefined, choice] as const
    const program = new Program(newWorkerWith(own, memory, at, 1, [task], ...given), false)
    program.around = (_name, make) => {
      const answer = make()
      if (answer !== Ended.WAITS) return answer
      // The Worker remembers what this one has asked for, so the next one gets another Worker.
      this.program = undefined
      return -BLOCK
    }
    this.program = program
    return program
  }
}
/**
 * One for each system. A Worker remembers what it found at a path for as long as the versions in the tables stay the same, and another
 * system can have the same ones with other files.
 */
const copies = new WeakMap<Side, CopiedWorker>()
function lookFrom(side: Side, { slot }: Now): Look {
  const { worker, task } = side.runners.get(slot)!
  const known = copies.get(side)
  if (known) return known.look(worker, task)
  const choice = choiceFor(worker.kernel.memory)
  if (!choice.modules) throw new Error("these programs need the Rust core")
  const copy = new CopiedWorker(choice, worker.at)
  copies.set(side, copy)
  return copy.look(worker, task)
}
/**
 * Which of two calls both systems make. What the first of them sees says it for the other one too, which has to see the same.
 */
function either(step: Step, other: Step, may: (at: Side) => boolean): Step {
  let isFirst: boolean | undefined
  const run = (at: Side): ReturnType<Step["run"]> => {
    const says = may(at)
    isFirst ??= says
    if (says !== isFirst) at.wrong.push(`before ${step.text} it sees something else`)
    return (isFirst ? step : other).run(at)
  }
  return { ...step, run }
}
const isEmpty = (side: Side, now: Now, follows: boolean): boolean => {
  const { by, task } = lookFrom(side, now)
  const found = by.stat(task, now.directory, now.path, follows)
  // A cache miss says nothing about the size. Let open fetch the name with its original flags.
  return typeof found !== "number" && found.size === 0
}
/** Rust gives a directory another one above it only for somebody who may write to it, as Linux does. TypeScript doesn't ask. */
const mayMove = (side: Side, now: Now, directory: number, path: string): boolean => {
  const { worker, task } = side.runners.get(now.slot)!
  const uid = worker.kernel.proc(task.home, P.Uid)
  if (uid === 0) return true
  const { by, task: copied } = lookFrom(side, now)
  const found = by.stat(copied, directory, path, false)
  // A name may have left the cache. Let the rename itself bring it back.
  if (typeof found === "number" || found.type !== FT_DIR) return true
  const needed = found.uid === uid ? 0o200 : 0o022
  return (found.mode & needed) === needed
}
const LONG_WITH_SLASH = /[^/]{256}\/+$/
/**
 * With these flags Rust answers as Linux does, and TypeScript with another error, or later: a directory cannot be new, a link that
 * is not followed is no directory, and nobody makes a directory in this way, whatever the path says and however long it is.
 */
function otherwiseIn(path: string, follows: boolean, flags: number): number {
  const isNoFile = !follows || (flags & Open.CREAT) !== 0
  const isNoNew = /(^|\/)\.{0,2}$/.test(path)
  const isLong = LONG_WITH_SLASH.test(path)
  return (isNoNew ? Open.EXCL : 0) | (isLong ? Open.CREAT : 0) | (isNoFile ? Open.DIRECTORY : 0)
}
const open: Make = (now) => {
  const { dice, directory, path } = now
  const follows = dice.rarely(5) ? 0 : FOLLOW
  const some = flagsFrom(dice)
  const flags = some & ~otherwiseIn(path, follows !== 0, some)
  const rights = dice.of([READS, WRITES, READS | WRITES, READS | WRITES])
  const appends = dice.rarely(5) ? FdFlag.APPEND : 0
  const openWith = (some: number): Step => {
    const args = [directory, follows, PATH, path.length, some, rights, 0, appends, 0o666, OUT]
    return call(now, "open", args, path, putText(path))
  }
  const step = openWith(flags)
  if ((flags & Open.TRUNC) === 0) return step
  // Rust gives an empty file new times when a program empties it, as Linux does. TypeScript doesn't.
  const without = openWith(flags & ~Open.TRUNC)
  return either(step, without, (at) => !isEmpty(at, now, follows !== 0))
}
const stat: Make = (now) => {
  const { dice, directory, path } = now
  const follows = dice.rarely(3) ? 0 : FOLLOW
  const args = [directory, follows, PATH, path.length, BUFFER, STAT_BYTES]
  return call(now, "stat", args, path, putText(path))
}
/** What a call says of bytes in the program's memory, and how it puts them there. */
function pieceFrom({ dice, index }: Now, isWritten: boolean): readonly [length: number, Fill] {
  const at = BUFFER + dice.below(9)
  const most = isWritten ? FILE_WRITE : GUEST_PAGES * PAGE - at
  const length = Math.min(dice.of(LENGTHS), most)
  const fill: Fill = (bytes, view) => {
    view.setUint32(IOVS, at, true)
    view.setUint32(IOVS + 4, length, true)
    if (!isWritten) return
    for (let i = 0; i < length; i++) bytes[at + i] = index + i + (i >>> 8)
  }
  return [length, fill]
}
/** A write here goes to three pages at most, and may have to clear the end of the one where the file ended. Behind the first ones are maps. */
const [MOST_PAGES, MOST_MAPS] = [4, 3] as const
/** An open file, whose descriptor is known to be there. */
function seenAt({ by, task }: Look, fd: number): Seen {
  const seen = by.fstat(task, fd)
  if (typeof seen === "number") throw new Error(`no look at descriptor ${fd}: ${seen}`)
  return seen
}
const hasRoom = (side: Side, now: Now, place = 0): boolean => {
  const { fd, slot } = now
  // Nobody is short of room in the first volume in these programs.
  if (!side.habits.volume) return true
  const { worker, task } = side.runners.get(slot)!
  const { kernel } = worker
  const file = kernel.file(task.home, fd)
  if (file < 0 || !isStored(kernel.fileWord(file, F.Kind))) return true
  const look = lookFrom(side, now)
  const { dev, size } = seenAt(look, fd)
  if (dev === FileSystem.FILES + FIRST_VOLUME) return true
  // One that is open only as a name has no position, and the write fails.
  const position = hasFile(side, now) ? look.by.seek(look.task, fd, 0, Whence.CUR) : 0
  if (position < 0) throw new Error(`no position of descriptor ${fd}: ${position}`)
  const furthest = Math.max(place, position, size) + FILE_WRITE
  return look.roomOf(fd) >= MOST_PAGES + (furthest > FIRST_MAP ? MOST_MAPS : 0)
}
/**
 * Where there is no room for all of a write, Rust writes the part that fits, as Linux does, and TypeScript nothing. In TypeScript a page
 * that takes the place of another one also counts beside that one until the write is over, so the new pages of the same write find less
 * room. So one byte is written there. `repaired.ts` has both.
 */
const withRoom = (step: Step, one: Step, now: Now, place?: number): Step =>
  either(step, one, (at) => hasRoom(at, now, place))
const onlyOne =
  (fill: Fill): Fill =>
  (bytes, view) => {
    fill(bytes, view)
    view.setUint32(IOVS + 4, 1, true)
  }
function move(now: Now, name: "read" | "write"): Step {
  const [length, fill] = pieceFrom(now, name === "write")
  const args = [now.fd, IOVS, 1, OUT]
  const step = call(now, name, args, `${length} bytes`, fill)
  if (name === "read" || length === 0) return step
  return withRoom(step, call(now, name, args, "one byte", onlyOne(fill)), now)
}
function moveAt(now: Now, name: "pread" | "pwrite"): Step {
  const place = now.dice.of(PLACES)
  const [length, fill] = pieceFrom(now, name === "pwrite")
  const args = [now.fd, IOVS, 1, place, OUT]
  const step = call(now, name, args, `${length} bytes`, fill)
  if (name === "pread" || length === 0) return step
  return withRoom(step, call(now, name, args, "one byte", onlyOne(fill)), now, place)
}
/** Rust refuses these for a name that is open and for nothing, as Linux does. TypeScript works on the file behind the name. */
const withFile =
  (make: Make, may = hasFile): Make =>
  (now) =>
    either(make(now), stat(now), (at) => may(at, now))
const hasFile = ({ runners }: Side, { slot, fd }: Now): boolean => {
  const { worker, task } = runners.get(slot)!
  const { kernel } = worker
  const file = kernel.file(task.home, fd)
  return file >= 0 && (kernel.fileWord(file, F.Flags) & FILE_PATH_ONLY) === 0
}
const seek: Make = (now) => {
  const place = now.dice.of(PLACES)
  if (now.dice.rarely(4)) return call(now, "seek", [now.fd, place % FIRST_MAP, Whence.END, OUT])
  return call(now, "seek", [now.fd, place, Whence.SET, OUT])
}
const ftruncate: Make = (now) => call(now, "ftruncate", [now.fd, now.dice.of(PLACES)])
const truncate: Make = (now) => {
  const { dice, path } = now
  const args = [directoryFor(now, path), PATH, path.length, dice.of(PLACES)]
  return call(now, "truncate", args, path, putText(path))
}
/**
 * In a directory that is gone Rust lists nothing, as Linux, and TypeScript the directory itself and the one above. `file-rules.ts` has
 * that. The terminal has the same number in Rust as in `stat`, for which `terminal-names.ts` has a case.
 */
const mayList = (side: Side, now: Now): boolean => {
  if (!hasFile(side, now)) return false
  const look = lookFrom(side, now)
  const { type, nlink } = seenAt(look, now.fd)
  if (type !== FT_DIR) return true
  if (nlink === 0) return false
  const terminal = look.by.stat(look.task, now.fd, "tty", false)
  return typeof terminal === "number" && terminal !== BLOCK
}
/** From some name on, into some room. */
const readdir: Make = (now) => {
  const room = Math.min(now.dice.of(LENGTHS), GUEST_PAGES * PAGE - BUFFER)
  return call(now, "readdir", [now.fd, BUFFER, room, now.dice.of([0, 0, 1, 2, 5, 30]), OUT])
}
/** Of an empty path Rust says that it leads nowhere, as Linux does, unless a link is open there. */
const readlink: Make = (now) => {
  const { dice, directory, path } = now
  if (path === "") return stat(now)
  const args = [directory, PATH, path.length, BUFFER, dice.of([5, 100, PAGE]), OUT]
  return call(now, "readlink", args, path, putText(path))
}
/** Rust asks the mode of a file, as Linux does. TypeScript only asks it who may run one. */
const access: Make = (now) => {
  const { path } = now
  const args = [directoryFor(now, path), PATH, path.length, 0, FOLLOW]
  return call(now, "access", args, path, putText(path))
}
const TIMES = [1_234_567_890_123, 9_876_543_210_987] as const
/** With none of them Rust answers as Linux does, and TypeScript looks for the file first. `file-rules.ts` has that. */
const timesFrom = (dice: Dice): number =>
  dice.of([
    SetTime.ATIME | SetTime.MTIME,
    SetTime.ATIME_NOW | SetTime.MTIME_NOW,
    SetTime.ATIME | SetTime.MTIME_NOW,
    SetTime.MTIME,
  ])
const futimens: Make = (now) => call(now, "futimens", [now.fd, ...TIMES, timesFrom(now.dice)])
const utimensat: Make = (now) => {
  const { dice, path } = now
  const follows = dice.rarely(3) ? 0 : FOLLOW
  const directory = directoryFor(now, path)
  const args = [directory, follows, PATH, path.length, ...TIMES, timesFrom(dice)]
  return call(now, "utimensat", args, path, putText(path))
}
/** Where a call finds its second text. */
const OTHER = 2 * PAGE
const putTexts =
  (path: string, other: string): Fill =>
  (bytes) => {
    for (const [at, text] of [
      [PATH, path],
      [OTHER, other],
    ] as const)
      for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i)
  }
/** Only a directory has a name with a slash at its end. For a new link both know that, otherwise TypeScript looks past the slash. */
const withoutSlash = (path: string): string => path.replace(/([^/])\/+$/, "$1")
const withPath =
  (name: "unlink" | "rmdir"): Make =>
  (now) => {
    const path = name === "unlink" ? withoutSlash(now.path) : now.path
    return call(now, name, [directoryFor(now, path), PATH, path.length], path, putText(path))
  }
const mkdir: Make = (now) => {
  const { path } = now
  const mode = now.dice.of([0o777, 0o755, 0o700, 0o770])
  const args = [directoryFor(now, path), PATH, path.length, mode]
  return call(now, "mkdir", args, path, putText(path))
}
const symlink: Make = (now) => {
  const { path } = now
  const text = now.dice.of(LINKS)
  const args = [OTHER, text.length, directoryFor(now, path, text), PATH, path.length]
  return call(now, "symlink", args, `${text.slice(0, 40)}, ${path}`, putTexts(path, text))
}
const withTwoPaths =
  (name: "link" | "rename"): Make =>
  (now) => {
    const [isLink, from] = [name === "link", withoutSlash(pathFrom(now.dice))]
    const path = isLink ? now.path : withoutSlash(now.path)
    const flags = isLink ? [0] : []
    const directory = directoryFor(now, path, from)
    // Rust looks the first path up before it asks for the second directory, as Linux. So both have the same, or none is asked for.
    const to = [from.startsWith("/") ? AT_CWD : directory, PATH, path.length]
    const args = [[directory], flags, [OTHER, from.length], to].flat()
    const step = call(now, name, args, `${from}, ${path}`, putTexts(path, from))
    if (isLink) return step
    return either(step, stat(now), (at) => mayMove(at, now, directory, from))
  }
const chdir: Make = (now) =>
  call(now, "chdir", [PATH, now.path.length], now.path, putText(now.path))
const fchdir: Make = (now) => call(now, "fchdir", [now.fd])
/** Without the sticky and the set-group bit, which only do something in Rust. `file-rules.ts` has cases for them. */
const MODES = [0o777, 0o666, 0o644, 0o600, 0o400, 0o770, 0] as const
const chmod: Make = (now) => {
  const { dice, path } = now
  const args = [directoryFor(now, path), PATH, path.length, FOLLOW, dice.of(MODES)]
  return call(now, "chmod", args, path, putText(path))
}
const fchmod: Make = (now) => call(now, "fchmod", [now.fd, now.dice.of(MODES)])
const close: Make = (now) => call(now, "close", [now.fd])
/** A child has the positions of its parent. */
const fork: Make = (now) => {
  if (now.side.runners.size >= MOST_RUNNERS) return close(now)
  const moves = now.dice.rarely(2)
  return { text: `fork(${moves})`, run: (at) => at.fork(now.slot, moves) }
}
const startThread: Make = (now) => {
  const { dice, side, slot } = now
  if (!side.habits.hasThreads || slot === 0) return stat(now)
  if (dice.rarely(2)) return { text: "start a thread", run: (at) => at.startThread(slot) }
  return { text: "take a thread", run: (at) => at.take(at.runners.get(slot)!.worker) }
}
const exit: Make = (now) => {
  const { side, slot } = now
  if (slot === 0 || side.runners.size < MOST_RUNNERS) return stat(now)
  return { text: "exit(0)", run: (at) => at.end(slot, 0) }
}
/** How often each is chosen. */
const CHOICES: readonly (readonly [number, Make])[] = [
  [8, open],
  [4, stat],
  [6, (now) => move(now, "write")],
  [4, (now) => move(now, "read")],
  [3, withFile(seek)],
  [3, close],
  [1, (now) => call(now, "dup", [now.fd, now.dice.below(12), now.dice.below(4)])],
  [1, withFile(ftruncate)],
  [1, truncate],
  [1, (now) => moveAt(now, "pread")],
  [1, (now) => moveAt(now, "pwrite")],
  [2, (now) => call(now, "fstat", [now.fd, BUFFER, STAT_BYTES])],
  [2, withFile(readdir, mayList)],
  [1, readlink],
  [1, access],
  [1, withFile(futimens)],
  [1, utimensat],
  [2, withPath("unlink")],
  [1, symlink],
  [1, withTwoPaths("link")],
  [2, withTwoPaths("rename")],
  [2, mkdir],
  [1, withPath("rmdir")],
  [1, chdir],
  [1, fchdir],
  [1, chmod],
  [1, fchmod],
  [1, fork],
  [1, startThread],
  [1, exit],
]
const MAKES = CHOICES.flatMap(([times, make]) => Array.from({ length: times }, () => make))
/** `slot` calls. */
function choose(dice: Dice, side: Side, slot: number, index: number): Step {
  const fd = dice.rarely(20) ? dice.of([-1, 64, 1000]) : dice.below(9)
  const directory = dice.rarely(6) ? fd : AT_CWD
  const { volume } = side.habits
  const path = volume && dice.rarely(3) ? `${volume.at}/${dice.of(NAMES)}` : pathFrom(dice)
  return dice.of(MAKES)({ dice, side, slot, index, fd, directory, path })
}

/** Few pages are soon used up. */
const VOLUMES = [{ at: "/open/d" }, { at: "/open/d", pages: 8 }] as const
const habitsOf = (seed: number): Habits => ({
  hasThreads: seed % 4 === 1,
  hasHandlers: false,
  watches: false,
  talks: false,
  isDurable: seed % 2 === 0,
  ...(seed % 3 === 0 ? { volume: VOLUMES[(seed / 3) % VOLUMES.length] } : {}),
})
export const FILES: Subject = { recorded, habitsOf, choose }
