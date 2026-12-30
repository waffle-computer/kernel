/** Calls that ask what a file is, or change its mode, its times or its size, and those that list and seek. */
import {
  FdFlag,
  FT_DIR,
  FT_FILE,
  FT_SYMLINK,
  Open,
  SetTime,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { Head, InodeField, ON_DISK, PAGE, STEP_PAGES } from "../../../kernel/tables/store.ts"
import { telling } from "../core/eventful.ts"
import { keepInMemory, LONG } from "../world.ts"
import {
  allSaved,
  type Case,
  type Cases,
  close,
  CREATE,
  CWD,
  dup2,
  fifo,
  fillFarApart,
  GROUP,
  MEMORY,
  mountMemory,
  observe,
  open,
  OWNER,
  pipe,
  READ,
  READ_WRITE,
  STRANGER,
  thread,
  unlink,
} from "./case.ts"
import { entriesOf, type Listed } from "./look/entries.ts"
import type { Answer, Program } from "./program.ts"

/** Why Linux answers otherwise. */
const LARGER = "a file can be larger there"

const FAR = 0xffff_fff0
const EIO = 29
const PATH_ONLY = { flags: Open.PATH } as const
const [ANY_FD, NONE] = [40, -1] as const
/** Where `fstat` puts the number of a file. */
const INO = 8
/** More than the stage holds, and more than what comes in one piece. */
const [MUCH, LITTLE] = [30_000, 300] as const

const fstat = (p: Program, fd: number): Answer => p.call("fd_filestat_ext", fd, STAT_BYTES)
/** A pipe has another number in Rust, see `file-rules.ts`. */
const forgetNumber = (p: Program): void =>
  void p.bytes.fill(0, p.out + INO, p.out + INO + BigInt64Array.BYTES_PER_ELEMENT)
const chmod = (p: Program, path: string, mode: number, flags: number = FOLLOW): Answer =>
  p.call("path_filestat_set_mode", CWD, path, flags, mode)
const fchmod = (p: Program, fd: number, mode: number): Answer =>
  p.call("fd_filestat_set_mode", fd, mode)
const [BOTH, BOTH_NOW] = [
  SetTime.ATIME | SetTime.MTIME,
  SetTime.ATIME_NOW | SetTime.MTIME_NOW,
] as const
/** In nanoseconds. The first is before 1970, which is a time like any other. */
const [EARLY, LATE] = [-1_234_567_890_123, 9_876_543_210_987] as const
const times = (p: Program, path: string, which: number, flags: number = FOLLOW): Answer =>
  p.call("path_filestat_set_times", CWD, flags, path, EARLY, LATE, which)
const ftimes = (p: Program, fd: number, which: number): Answer =>
  p.call("fd_filestat_set_times", fd, EARLY, LATE, which)
const [EITHER_READ, EITHER_WRITTEN] = [
  SetTime.ATIME | SetTime.ATIME_NOW,
  SetTime.MTIME | SetTime.MTIME_NOW,
] as const
const UNKNOWN_TIME = (EITHER_READ | EITHER_WRITTEN) + 1
const bothTimes = (p: Program, which: number): readonly Answer[] => [
  open(p, "/open/a"),
  times(p, "/open/a", which),
  ftimes(p, 0, which),
]
const [READS, WRITES, RUNS] = [4, 2, 1] as const
const access = (p: Program, path: string, mode: number, flags: number = FOLLOW): Answer =>
  p.call("path_access", CWD, path, mode, flags)
const seek = (p: Program, offset: number, whence: number, fd = 0): Answer =>
  p.call("fd_seek", fd, offset, whence)
const resize = (p: Program, size: number, fd = 0): Answer =>
  p.call("fd_filestat_set_size", fd, size)
const truncate = (p: Program, path: string, size: number): Answer =>
  p.call("path_truncate", CWD, path, size)
const readlink = (p: Program, path: string, room: number = LITTLE): Answer =>
  p.call("path_readlink", CWD, path, room)
const list = (p: Program, room: number, cookie: number = 0, fd = 0): Answer =>
  p.call("fd_readdir", fd, room, cookie)
/** A file of so many bytes that the caller can read and write. */
function file(p: Program, bytes: number, how: { fdflags?: number } = {}): void {
  open(p, "/open/file", { ...CREATE, ...how })
  // Of more bytes at once the versions take the pages in another order.
  for (let left = bytes; left > 0; left -= PAGE) p.write(0, Math.min(left, PAGE))
}
/** For a list that goes on from a place, in a directory with these entries. */
const goesOnFrom = (entries: readonly Listed[]): Pick<Case, "unlikeLinux" | "linuxVaries"> => ({
  unlikeLinux: "it goes on from a place, and each file system gives places of its own",
  linuxVaries: { entries },
})
const OF_OPEN = entriesOf("/open", {
  a: FT_FILE,
  d: FT_DIR,
  e: FT_DIR,
  new: FT_SYMLINK,
  self: FT_SYMLINK,
  slash: FT_SYMLINK,
  [LONG]: FT_FILE,
})
const OF_HOME = entriesOf("/home/u", { file: FT_FILE, group: FT_FILE, pub: FT_DIR, ro: FT_FILE })
/** Of an entry in a list, without its name. */
const ENTRY = 24
/** An empty directory gets directories whose names have so many bytes, each of them another one. */
const nameOf = (bytes: number): string =>
  `/open/e/${"abcdefghijklmnopqrstuvwxyz0123456789".repeat(2).slice(0, bytes)}`
function nameLengths(p: Program, lengths: readonly number[]): void {
  for (const bytes of lengths) p.call("path_create_directory", CWD, nameOf(bytes))
  open(p, "/open/e", { flags: Open.DIRECTORY })
}
/** So many that they don't come in one piece. */
const MANY_NAMES = Array.from({ length: 120 }, (_, i) =>
  i % 3 === 0 ? `${LONG}${LONG}${LONG}${i}` : `name-${i}`,
)
function fullDirectory(p: Program): void {
  for (const name of MANY_NAMES) p.call("path_create_directory", CWD, `/open/e/${name}`)
  open(p, "/open/e", { flags: Open.DIRECTORY })
}
export const ATTRIBUTE_CASES: Cases = {
  // ---- stat ----
  "look at a file, as Preview 1 has it": {
    call: (p) => p.call("path_filestat_get", CWD, FOLLOW, "/homel/file"),
  },
  "look at a link, as Preview 1 has it": {
    call: (p) => p.call("path_filestat_get", CWD, 0, "/l1"),
  },
  "look at nothing, as Preview 1 has it": {
    call: (p) => p.call("path_filestat_get", CWD, FOLLOW, "/open/none"),
  },
  "look at an open file": {
    prepare: (p) => open(p, "/home/u/file"),
    call: (p) => fstat(p, 0),
  },
  "look at an open file, as Preview 1 has it": {
    prepare: (p) => open(p, "/home/u/file"),
    call: (p) => p.call("fd_filestat_get", 0),
  },
  "look at an open file of one byte and one page": {
    prepare: (p) => file(p, 4097),
    call: (p) => fstat(p, 0),
  },
  "look at an open file in a thread": {
    prepare: (p) => {
      open(p, "/home/u/file")
      thread(p)
    },
    call: (p) => fstat(p, 0),
  },
  "look at an open file that has no name any more": {
    prepare: (p) => {
      open(p, "/open/a")
      unlink(p, "/open/a")
    },
    call: (p) => fstat(p, 0),
  },
  // What the call before has told must not shine through.
  "look at an open pipe after a file": {
    unlikeLinux: "Preview 1 reports an unknown type and the extended flags identify a FIFO",
    unlikeTypeScript: "it reports zero for all three pipe times",
    prepare: (p) => {
      open(p, "/home/u/file")
      pipe(p)
    },
    call: (p) => {
      const errnos = [fstat(p, 0), fstat(p, 1)]
      forgetNumber(p)
      return errnos
    },
  },
  "look at an open directory": { prepare: (p) => open(p, "/home/u"), call: (p) => fstat(p, 0) },
  "look at an open device": { prepare: (p) => open(p, "/dev/null"), call: (p) => fstat(p, 0) },
  "look at an open link": {
    prepare: (p) => open(p, "/l1", { ...PATH_ONLY, follow: 0 }),
    call: (p) => fstat(p, 0),
  },
  "look at an open file in memory": {
    prepare: (p) => {
      mountMemory(p)
      open(p, `${MEMORY}/file`, CREATE)
    },
    call: (p) => fstat(p, 0),
  },
  "look at a pipe of somebody else": {
    prepare: (p) => {
      pipe(p.as(OWNER))
      p.write(1, 700)
      p.as(STRANGER)
    },
    call: (p) => {
      const errno = fstat(p, 0)
      forgetNumber(p)
      return errno
    },
  },
  "look at a file that is not open": { call: (p) => fstat(p, ANY_FD) },
  "look at an open file with too little room": {
    prepare: (p) => open(p, "/open/a"),
    call: (p) => p.call("fd_filestat_ext", 0, STAT_BYTES - 8),
  },
  "look at an open file with no room": {
    prepare: (p) => open(p, "/open/a"),
    call: (p) => p.call("fd_filestat_get", 0, { at: FAR }),
  },

  // ---- Modes ----
  "change a mode": { call: (p) => chmod(p.as(OWNER), "/homel/file", 0o7751) },
  "change a mode, with more bits than there are": {
    call: (p) => chmod(p, "/home/u/file", 0o170644),
  },
  "change a mode to what it was": { call: (p) => chmod(p, "/home/u/file", 0o644) },
  "change the mode of a directory": { call: (p) => chmod(p.as(OWNER), "/home/u", 0o700) },
  "change who may write a directory": { call: (p) => chmod(p.as(OWNER), "/home/u", 0o770) },
  "change the mode of what a link names": { call: (p) => chmod(p, "/l2", 0o600) },
  "change the mode of somebody else's file": {
    call: (p) => chmod(p.as(STRANGER), "/open/a", 0o600),
  },
  "change the mode of nothing": { call: (p) => chmod(p, "/open/none", 0o600) },
  "change the mode of a file in memory": {
    prepare: (p) => {
      mountMemory(p)
      open(p, `${MEMORY}/file`, CREATE)
    },
    call: (p) => chmod(p, `${MEMORY}/file`, 0o600),
  },
  "change a mode that somebody watches": {
    prepare: (p) => observe(p, "/open/a"),
    call: (p) => chmod(telling(p), "/open/a", 0o600),
  },
  "change the mode of an open file": {
    prepare: (p) => open(p.as(OWNER), "/home/u/file"),
    call: (p) => fchmod(p, 0, 0o4600),
  },
  "change the mode of an open directory": {
    prepare: (p) => open(p, "/open/d"),
    call: (p) => fchmod(p, 0, 0o1666),
  },
  "change the mode of somebody else's open file": {
    prepare: (p) => open(p.as(GROUP), "/home/u/file"),
    call: (p) => fchmod(p, 0, 0o666),
  },
  "change the mode of a name that is open": {
    prepare: (p) => open(p, "/open/a", PATH_ONLY),
    call: (p) => fchmod(p, 0, 0o600),
  },
  "change the mode of a named FIFO": {
    unlikeTypeScript: "it treats the FIFO as a pipe and refuses fchmod with ESPIPE",
    prepare: fifo,
    call: (p) => fchmod(p, 0, 0o640),
  },
  "change the mode of a pipe": {
    unlikeTypeScript: "it refuses fchmod on a pipe with ESPIPE",
    prepare: (p) => pipe(p),
    call: (p) => fchmod(p, 0, 0o600),
  },
  "change the mode of what is not open": { call: (p) => fchmod(p, NONE, 0o600) },

  // ---- Times ----
  "set both times": { call: (p) => times(p.as(OWNER), "/homel/file", BOTH) },
  "set both times to now": { call: (p) => times(p, "/open/a", BOTH_NOW) },
  "set one time, and the other to now": {
    call: (p) => times(p, "/open/a", SetTime.ATIME_NOW | SetTime.MTIME),
  },
  "set only when it was read": { call: (p) => times(p, "/open/a", SetTime.ATIME) },
  "set only when it was written, to now": { call: (p) => times(p, "/open/a", SetTime.MTIME_NOW) },
  "set no time": { call: (p) => times(p.as(STRANGER), "/etc/passwd", 0) },
  "set the times of a link": { call: (p) => times(p, "/l1", BOTH, 0) },
  "set the times of what a link names": { call: (p) => times(p, "/l1", BOTH) },
  "set the times of a directory": { call: (p) => times(p, "/open", BOTH) },
  "set the times of somebody else's file": {
    call: (p) => times(p.as(STRANGER), "/open/a", BOTH),
  },
  "set the times of somebody else's file to now": {
    call: (p) => times(p.as(STRANGER), "/open/a", BOTH_NOW),
  },
  "set the times of a file that the caller may not write": {
    call: (p) => times(p.as(STRANGER), "/etc/passwd", BOTH_NOW),
  },
  "set the times of nothing": { call: (p) => times(p, "/open/none", BOTH) },
  "set the times of a file that somebody watches": {
    prepare: (p) => observe(p, "/open/a"),
    call: (p) => times(telling(p), "/open/a", BOTH),
  },
  "set the times of an open file": {
    prepare: (p) => open(p, "/home/u/file"),
    call: (p) => ftimes(p, 0, BOTH),
  },
  "set the times of an open file to now": {
    prepare: (p) => open(p.as(STRANGER), "/open/a"),
    call: (p) => ftimes(p, 0, BOTH_NOW),
  },
  // Each of them for both calls. No bit but those of `SetTime` means anything.
  "set a read time to what is given and to now": { call: (p) => bothTimes(p, EITHER_READ) },
  "set a change time to what is given and to now": { call: (p) => bothTimes(p, EITHER_WRITTEN) },
  "set times in a way that nobody knows": {
    call: (p) => bothTimes(p, SetTime.ATIME | UNKNOWN_TIME),
  },
  "set the times of nothing to what is given and to now": {
    call: (p) => [times(p, "/open/none", EITHER_READ), ftimes(p, ANY_FD, EITHER_READ)],
  },
  "set the times of a named FIFO": {
    unlikeTypeScript: "it treats the FIFO as a pipe and refuses futimens with EBADF",
    prepare: fifo,
    call: (p) => ftimes(p, 0, BOTH),
  },
  "set the times of a pipe": {
    unlikeTypeScript: "it refuses futimens on a pipe with EBADF",
    prepare: (p) => pipe(p),
    call: (p) => ftimes(p, 0, BOTH),
  },
  "set the times of what is not open": { call: (p) => ftimes(p, ANY_FD, BOTH) },

  // ---- access ----
  "ask whether a file is there": { call: (p) => access(p.as(OWNER), "/homel/file", 0) },
  "ask whether nothing is there": { call: (p) => access(p, "/open/none", 0) },
  "ask whether a link is there": { call: (p) => access(p, "/nowhere", 0, 0) },
  "ask to read a file": { call: (p) => access(p.as(OWNER), "/home/u/file", READS | WRITES) },
  "ask to run a file": { call: (p) => access(p, "/home/u/file", RUNS) },
  "ask to run a program": { call: (p) => access(p.as(OWNER), "/bin/tool", RUNS | READS) },
  "ask to run a program that is somebody else's": {
    prepare: (p) => chmod(p, "/home/u/file", 0o700),
    call: (p) => access(p.as(STRANGER), "/open/slash/file", RUNS),
  },
  "ask to search a directory": { call: (p) => access(p, "/home/u", RUNS) },

  // ---- Positions ----
  "go to a place": {
    prepare: (p) => open(p, "/home/u/file"),
    call: (p) => seek(p, 5000, Whence.SET),
  },
  "go on from a place": {
    prepare: (p) => {
      open(p, "/home/u/file")
      p.read(0, 300)
    },
    call: (p) => seek(p, -100, Whence.CUR),
  },
  "go behind the end": {
    prepare: (p) => open(p, "/home/u/file"),
    call: (p) => seek(p, 2 ** 31, Whence.END),
  },
  "go before the start": {
    prepare: (p) => open(p, "/home/u/file"),
    call: (p) => seek(p, -1, Whence.SET),
  },
  "go further than any file": {
    unlikeLinux: LARGER,
    prepare: (p) => open(p, "/home/u/file"),
    call: (p) => seek(p, 2 ** 52, Whence.SET),
  },
  "go to a place from nowhere": {
    prepare: (p) => open(p, "/home/u/file"),
    call: (p) => seek(p, 0, 3),
  },
  "go to a place in a file that two descriptors have": {
    prepare: (p) => {
      open(p, "/home/u/file")
      dup2(p, 0, 5)
    },
    call: (p) => seek(p, 77, Whence.SET, 5),
  },
  "go to a place in a thread": {
    prepare: (p) => {
      open(p, "/home/u/file")
      thread(p)
    },
    call: (p) => seek(p, 77, Whence.SET),
  },
  "go to a place in a directory": {
    prepare: (p) => open(p, "/home/u"),
    call: (p) => seek(p, 2, Whence.SET),
  },
  "go to a place in a device": {
    prepare: (p) => open(p, "/dev/null"),
    call: (p) => seek(p, 9, Whence.SET),
  },
  "go to a place in a pipe": { prepare: (p) => pipe(p), call: (p) => seek(p, 0, Whence.CUR) },
  "go to a place in what is not open": { call: (p) => seek(p, 0, Whence.SET, ANY_FD) },
  "tell the place": {
    prepare: (p) => {
      open(p, "/home/u/file")
      p.read(0, 8, 300)
    },
    call: (p) => p.call("fd_tell", 0),
  },
  "tell the place in a pipe": { prepare: (p) => pipe(p), call: (p) => p.call("fd_tell", 0) },

  // ---- Bytes at a place ----
  "read at a place": {
    prepare: (p) => file(p, 9000),
    call: (p) => p.readAt(0, 3900, 100, 700),
  },
  "read much at a place": {
    prepare: (p) => file(p, 40_000),
    call: (p) => p.readAt(0, 5, MUCH),
  },
  "read at a place in a thread": {
    prepare: (p) => {
      file(p, 40_000)
      thread(p)
    },
    call: (p) => p.readAt(0, 5, MUCH),
  },
  "read at a place behind the end": {
    prepare: (p) => file(p, 100),
    call: (p) => p.readAt(0, 100, 10),
  },
  "read at a place before the start": {
    prepare: (p) => file(p, 100),
    call: (p) => p.readAt(0, -1, 10),
  },
  "read at a place in a directory": {
    prepare: (p) => open(p, "/home/u"),
    call: (p) => p.readAt(0, 0, 10),
  },
  "read at a place in a device": {
    prepare: (p) => open(p, "/dev/null"),
    call: (p) => p.readAt(0, 0, 10),
  },
  "read at a place in a pipe": {
    prepare: (p) => pipe(p),
    call: (p) => p.readAt(0, 0, 10),
  },
  "read at a place in what is not open for that": {
    prepare: (p) => open(p, "/open/a", { rights: READ_WRITE & ~READ }),
    call: (p) => p.readAt(0, 0, 10),
  },
  // In one piece, because TypeScript makes a change of each.
  "write at a place": {
    prepare: (p) => file(p, 9000),
    call: (p) => p.writeAt(0, 3900, 800),
  },
  "write at a place behind the end": {
    prepare: (p) => file(p, 100),
    call: (p) => p.writeAt(0, 20_000, 800),
  },
  "write at a place in a file that is written at its end": {
    prepare: (p) => file(p, 100, { fdflags: FdFlag.APPEND }),
    call: (p) => p.writeAt(0, 0, 800),
  },
  "write at a place in a pipe": {
    prepare: (p) => pipe(p),
    call: (p) => p.writeAt(1, 0, 10),
  },
  "write at a place in a device": {
    prepare: (p) => open(p, "/dev/null", { rights: READ_WRITE }),
    call: (p) => p.writeAt(0, 0, 10),
  },

  // ---- Sizes ----
  "cut a file": { prepare: (p) => file(p, 9000), call: (p) => resize(p, 5000) },
  "cut a file to nothing": { prepare: (p) => file(p, 9000), call: (p) => resize(p, 0) },
  "make a file longer": { prepare: (p) => file(p, 5000), call: (p) => resize(p, 9000) },
  "make a file longer within its last page": {
    prepare: (p) => {
      file(p, 5000)
      resize(p, 4500)
    },
    call: (p) => resize(p, 4900),
  },
  "leave a file as long as it is": { prepare: (p) => file(p, 5000), call: (p) => resize(p, 5000) },
  // The cache has fewer pages than one step frees, but a file of this length is cut in steps all the same.
  "cut a file that is longer than one step": {
    prepare: (p) => {
      file(p, 9000)
      p.writeAt(0, (STEP_PAGES + 20) * PAGE, 100)
    },
    call: (p) => resize(p, 3 * PAGE + 1),
  },
  "cut a file in several steps": {
    prepare: (p) => {
      fillFarApart(p, "/open/file")
      open(p, "/open/file", { rights: READ_WRITE })
    },
    call: (p) => resize(p, 1),
  },
  "cut a file by its name in several steps": {
    // The thread keeps the file in its own row meanwhile. TypeScript has a handle for that, which belongs to the Worker. Whoever
    // clears up after a thread or a process lets go of what it keeps, see "open that empties a file" in `core/stopped.ts`.
    isInPieces: true,
    prepare: (p) => fillFarApart(p, "/open/file"),
    call: (p) => truncate(p, "/open/file", 1),
  },
  "make a file too long": {
    unlikeLinux: LARGER,
    prepare: (p) => file(p, 10),
    call: (p) => resize(p, 2 ** 52),
  },
  "give a file less than nothing": { prepare: (p) => file(p, 10), call: (p) => resize(p, -1) },
  "cut a file that is open to be read": {
    prepare: (p) => open(p, "/open/a"),
    call: (p) => resize(p, 0),
  },
  "cut a directory": { prepare: (p) => open(p, "/open/d"), call: (p) => resize(p, 0) },
  "cut a pipe": { prepare: (p) => pipe(p), call: (p) => resize(p, 0, 1) },
  "cut a file in memory": {
    prepare: (p) => {
      mountMemory(p)
      open(p, `${MEMORY}/file`, CREATE)
      p.write(0, 9000)
    },
    call: (p) => resize(p, 1),
  },
  "cut a file by its name that somebody watches": {
    prepare: (p) => observe(p, "/open/a"),
    call: (p) => truncate(telling(p), "/open/a", 7),
  },
  "cut a file by its name": { call: (p) => truncate(p.as(OWNER), "/homel/file", 4097) },
  "make a file longer by its name": { call: (p) => truncate(p, "/open/b", 100_000) },
  "cut a file by a name that is a directory": { call: (p) => truncate(p, "/open/d", 0) },
  "cut a file by a name that is a device": { call: (p) => truncate(p, "/dev/null", 0) },
  "cut a file by its name that the caller may not write": {
    call: (p) => truncate(p.as(STRANGER), "/etc/passwd", 0),
  },
  "cut nothing by its name": { call: (p) => truncate(p, "/open/none", 0) },
  "give a file less than nothing by its name": { call: (p) => truncate(p, "/open/a", -1) },
  "cut a program by its name": { call: (p) => truncate(p, "/bin/tool", 0) },
  // Its bytes come into the file first.
  "cut a program by its name, but not its start": {
    isInPieces: true,
    call: (p) => truncate(p, "/bin/tool", 3),
  },

  // ---- Lists ----
  "list a directory": { prepare: (p) => open(p, "/home/u"), call: (p) => list(p, 4096) },
  "list the root": { prepare: (p) => open(p, "/"), call: (p) => list(p, 4096) },
  "list an empty directory": { prepare: (p) => open(p, "/open/e"), call: (p) => list(p, 4096) },
  "list a directory in pieces": {
    prepare: (p) => open(p, "/home/u"),
    call: (p) => [list(p, 100), list(p, 100, 1), list(p, 100, 3), list(p, 4096, 5)],
    ...goesOnFrom(OF_HOME),
  },
  "list a directory where a name goes": {
    prepare: (p) => {
      open(p, "/open")
      list(p, 100, 4)
      unlink(p, "/open/b")
    },
    call: (p) => [list(p, 4096, 4), list(p, 4096, 5)],
    ...goesOnFrom(OF_OPEN),
  },
  "list a directory where the last name that came goes, and the one behind it": {
    prepare: (p) => {
      nameLengths(p, [1, 2, 3, 4])
      // The first two. The row of the open file remembers the second.
      list(p, ENTRY + 1 + ENTRY + 2 + 1, 2)
      for (const bytes of [2, 3]) p.call("path_remove_directory", CWD, nameOf(bytes))
    },
    call: (p) => list(p, 4096, 4),
    ...goesOnFrom(entriesOf("/open/e", { a: FT_DIR, abcd: FT_DIR })),
  },
  // A row has room for 28 bytes. Longer ones are in pieces.
  "list names of every length": {
    prepare: (p) => nameLengths(p, [1, 7, 8, 15, 16, 17, 23, 24, 25, 27, 28, 29, 56, 57]),
    call: (p) => list(p, 4096),
  },
  "list a directory with a FIFO": {
    prepare: (p) => {
      const errno = p.world.root.mkfifo("/open/fifo", 0o666)
      if (errno !== 0) throw new Error(`no FIFO: ${errno}`)
      open(p, "/open")
    },
    call: (p) => list(p, 4096),
  },
  // The table of files on the disk has them then, which their numbers say. No program sees that.
  "list files that are saved": {
    prepare: (p) => {
      open(p, "/home/u")
      const { at, store } = p.world
      const row = at.inode + p.world.rowOf("/home/u/file") * InodeField.WORDS
      store[row + InodeField.FILE]! |= ON_DISK
    },
    call: (p) => list(p, 4096),
  },
  "list a directory with no room": {
    prepare: (p) => open(p, "/home/u"),
    call: (p) => [list(p, 0), list(p, 10), list(p, 24), list(p, 25)],
  },
  "list a directory with many names": { prepare: fullDirectory, call: (p) => list(p, 20_000) },
  "list a directory with many names into little": {
    prepare: fullDirectory,
    call: (p) => [list(p, 8192), list(p, 8193), list(p, 8000), list(p, 2000, 9)],
    unlikeLinux:
      "each file system has the names in an order of its own, and the first ones find room",
    linuxVaries: {
      entries: entriesOf("/open/e", Object.fromEntries(MANY_NAMES.map((name) => [name, FT_DIR]))),
    },
  },
  "list a directory from behind its end": {
    prepare: (p) => open(p, "/home/u"),
    call: (p) => [list(p, 4096, 1000), list(p, 4096, 2 ** 40)],
    ...goesOnFrom(OF_HOME),
  },
  "list a file": { prepare: (p) => open(p, "/open/a"), call: (p) => list(p, 4096) },
  "list what is not open": { call: (p) => list(p, 4096, 0, ANY_FD) },
  // ---- readlink ----
  "read a link": { call: (p) => readlink(p.as(OWNER), "/up") },
  "read a link that is not there into a place outside the memory": {
    call: (p) => p.call("path_readlink", CWD, "/open/none", { at: FAR, length: LITTLE }),
  },
  "read a long link": {
    prepare: (p) => p.call("path_symlink", `${LONG}${LONG}x`, CWD, "/open/link"),
    call: (p) => readlink(p, "/open/link"),
  },
  "read the start of a link": { call: (p) => readlink(p, "/l1", 5) },
  "read nothing of a link": {
    unlikeTypeScript: "it answers that nothing was read",
    call: (p) => readlink(p, "/l1", 0),
  },
  "read a file as a link": { call: (p) => readlink(p, "/open/a") },
  "read no link": { call: (p) => readlink(p, "/open/none") },
  // ---- Saving ----
  "save a file": { prepare: (p) => file(p, 100), call: (p) => p.call("fd_sync", 0) },
  "save the bytes of a file": {
    prepare: (p) => file(p, 100),
    call: (p) => p.call("fd_datasync", 0),
  },
  "save everything": { prepare: (p) => file(p, 100), call: (p) => p.call("sync") },
  "save a directory": { prepare: (p) => open(p, "/open"), call: (p) => p.call("fd_sync", 0) },
  "save a file on a page without storage": {
    prepare: (p) => {
      file(p, 100)
      keepInMemory(p.world, 1)
    },
    call: (p) => [p.call("fd_sync", 0), p.call("fd_datasync", 0), p.call("sync")],
  },
  "save a file on a page without storage when the disk Worker is gone": {
    prepare: (p) => {
      file(p, 100)
      keepInMemory(p.world, 1)
      p.world.store[Head.DISK_GONE] = 1
    },
    call: (p) => [p.call("fd_sync", 0), p.call("sync")],
  },
  "save a file when nothing has changed": {
    prepare: (p) => {
      open(p, "/open/a")
      allSaved(p)
    },
    call: (p) => p.call("fd_sync", 0),
  },
  "save a file when another tab may still take back what was saved": {
    prepare: (p) => {
      open(p, "/open/a")
      allSaved(p)
      p.world.store[Head.MARKED] = 0
    },
    call: (p) => p.call("fd_sync", 0),
  },
  "save a file while nobody knows whether the site was cleared": {
    prepare: (p) => {
      open(p, "/open/a")
      allSaved(p)
      p.world.store[Head.FILE_DOUBTS] = 1
    },
    call: (p) => [p.call("fd_sync", 0), p.call("fd_datasync", 0)],
  },
  "save everything while nobody knows whether the site was cleared": {
    prepare: (p) => {
      allSaved(p)
      p.world.store[Head.FILE_DOUBTS] = 1
    },
    call: (p) => p.call("sync"),
  },
  "save a file when the disk Worker has looked into an earlier doubt only": {
    prepare: (p) => {
      open(p, "/open/a")
      allSaved(p)
      p.world.store[Head.FILE_DOUBTS] = 2
      p.world.store[Head.DOUBTS_SETTLED] = 1
    },
    call: (p) => p.call("fd_sync", 0),
  },
  "save a file when the disk Worker has looked into every doubt": {
    prepare: (p) => {
      open(p, "/open/a")
      allSaved(p)
      p.world.store[Head.FILE_DOUBTS] = 2
      p.world.store[Head.DOUBTS_SETTLED] = 2
    },
    call: (p) => p.call("fd_sync", 0),
  },
  "save a file while the disk is at it": {
    prepare: (p) => {
      open(p, "/open/a")
      allSaved(p)
      p.world.store[Head.COMMITTING] = 1
    },
    call: (p) => p.call("fd_sync", 0),
  },
  "save a file after that went wrong": {
    prepare: (p) => {
      open(p, "/open/a")
      allSaved(p)
      p.world.store[Head.SYNC_ERRNO] = EIO
    },
    call: (p) => p.call("fd_sync", 0),
  },
  "save a file when the disk is gone": {
    prepare: (p) => {
      open(p, "/open/a")
      p.world.store[Head.DISK_GONE] = 1
    },
    call: (p) => [p.call("fd_sync", 0), p.call("sync")],
  },
  "save a pipe": { prepare: (p) => pipe(p), call: (p) => p.call("fd_sync", 0) },
  "save what is not open": { call: (p) => p.call("fd_sync", ANY_FD) },
  "close after a list": {
    prepare: (p) => {
      open(p, "/home/u")
      list(p, 4096)
    },
    call: (p) => close(p, 0),
  },
}
