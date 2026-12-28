/** Random programs that work with files and names, for `together.ts`. */
import { BLOCK, Stat } from "../../../kernel/abi/calls.ts"
import { FdFlag, Open, SetTime, Whence } from "../../../kernel/abi/wire.ts"
import { type Room, RoomKind, roomOf } from "../../../kernel/core-ts/files/src/shared/disk-state.ts"
import { FIRST_VOLUME } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { FileType } from "../../../kernel/core-ts/files/src/store.ts"
import { FILE_PATH_ONLY, isStored } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { F, FOLLOW, P, STAT_BYTES, type Task } from "../core.ts"
import { AT_CWD, LONG, type World } from "../world.ts"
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
/** Rust writes up to 8 KiB, and TypeScript what is longer. */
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
      return at.call(slot, name, args)
    },
  }
}
/** Of a text that is empty and a descriptor that is not open, Rust tells the first, as Linux does, and TypeScript the second. */
const directoryFor = ({ directory }: Now, ...texts: readonly string[]): number =>
  texts.includes("") ? AT_CWD : directory
/**
 * Which of two calls both systems make. What the first of them sees says it for the other one too, because the names that it takes to
 * see that may be on disk in only one of them. The other one looks as well, because that may bring names.
 */
function either(step: Step, other: Step, may: (at: Side) => boolean): Step {
  let isFirst: boolean | undefined
  const run = (at: Side): ReturnType<Step["run"]> => {
    const says = may(at)
    isFirst ??= says
    return (isFirst ? step : other).run(at)
  }
  return { ...step, run }
}
/** Where only one side has names on disk, a look that no program makes doesn't ask for them. It is over with `BLOCK` like one that does. */
const ASKS_NOTHING = { load: () => BLOCK, names: () => BLOCK, room: () => BLOCK } as const
function look(
  { runners, habits }: Side,
  { slot }: Now,
  see: (calls: World["calls"], task: Task) => number,
): number {
  const { worker, task } = runners.get(slot)!
  const { calls, files } = worker
  const { loader } = files
  if (habits.namesAreAway) files.loader = ASKS_NOTHING
  const said = see(calls, task)
  files.loader = loader
  calls.letGo(task, 0)
  return said
}
const isEmpty = (side: Side, now: Now, follows: boolean): boolean => {
  const { directory, path } = now
  const found = new Stat()
  const errno = look(side, now, (calls, task) => calls.stat(task, directory, path, follows, found))
  return errno === BLOCK || (errno === 0 && found.size === 0)
}
/** Rust gives a directory another one above it only for somebody who may write to it, as Linux does. TypeScript doesn't ask. */
const mayMove = (side: Side, now: Now, directory: number, path: string): boolean => {
  const { worker, task } = side.runners.get(now.slot)!
  const uid = worker.kernel.proc(task.home, P.Uid)
  const found = new Stat()
  const errno = look(side, now, (calls) => calls.stat(task, directory, path, false, found))
  if (errno === BLOCK) return false
  const needed = found.uid === uid ? 0o200 : 0o022
  return errno !== 0 || uid === 0 || found.type !== FileType.DIR || (found.mode & needed) === needed
}
/** Of several things that are wrong, Rust tells the one that Linux tells, so this only says that there is one. */
const withAnyErrno = (step: Step, slot: number): Step => ({
  ...step,
  run(at) {
    at.runners.get(slot)!.anyErrno = true
    return step.run(at)
  },
})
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
const room: Room = {
  kind: RoomKind.MEMORY,
  blocks: 0,
  free: 0,
  available: 0,
  files: 0,
  freeFiles: 0,
}
const hasRoom = ({ runners }: Side, { slot, fd }: Now, place = 0): boolean => {
  const { worker, task } = runners.get(slot)!
  const { kernel, files } = worker
  const file = kernel.file(task.home, fd)
  if (file < 0 || !isStored(kernel.fileWord(file, F.Kind))) return true
  const handle = kernel.fileWord(file, F.Target)
  const volume = files.volumeOf(files.inoOf(handle))
  // Nobody is short of room there in these programs.
  if (volume === FIRST_VOLUME) return true
  const found = new Stat()
  worker.calls.letGo(task, worker.calls.fstat(task, fd, found))
  const furthest = Math.max(place, files.position(handle), found.size) + FILE_WRITE
  roomOf(files.w, files.at, volume, room)
  return room.free >= MOST_PAGES + (furthest > FIRST_MAP ? MOST_MAPS : 0)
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
  const found = new Stat()
  const errno = look(side, now, (calls, task) => calls.fstat(task, now.fd, found))
  if (errno !== 0 || found.type !== FileType.DIR) return true
  if (found.nlink === 0) return false
  const said = look(side, now, (calls, task) => calls.stat(task, now.fd, "tty", false, found))
  return said !== 0 && said !== BLOCK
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
    const move = withAnyErrno(step, now.slot)
    return either(move, stat(now), (at) => mayMove(at, now, directory, from))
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
  return { text: "fork", run: (at) => at.fork(now.slot, moves) }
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
  return { text: "exit", run: (at) => at.end(slot, 0) }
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
export const FILES: Subject = { habitsOf, choose }
