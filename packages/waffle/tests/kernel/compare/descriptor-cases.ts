/** Calls that ask about descriptors and change them, and `umask`. */
import { FdFlag, Open } from "../../../kernel/abi/wire.ts"
import { Durable, Head } from "../../../kernel/tables/store.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { FD_PREOPEN, P, PROC_BASE } from "../../../kernel/tables/layout.ts"
import { selectedCore } from "../host-reply.ts"
import { forgetName } from "../world.ts"
import {
  allSaved,
  as,
  type Cases,
  joined,
  childOf,
  close,
  CREATE,
  CWD,
  dup2,
  leaveToCall,
  open,
  pipe,
  READ_WRITE,
  thread,
  unlink,
  somebodyLocks,
} from "./case.ts"
import type { Answer, Program } from "./program.ts"

const NOBODY_HAS = 9
/** Nothing has this name before. `/open/new` is a link. */
const MINE = "/open/mine"
const FAR = 0xffff_fff8
/** What `fd_cloexec` does. */
const [STAYS, CLOSES, ASK] = [0, 1, 2] as const
const cloexec = (p: Program, fd: number, mode: number): Answer => p.call("fd_cloexec", fd, mode)
const flagsOf = (p: Program, fd: number): Answer => p.call("fd_fdstat_get", fd)
const setFlags = (p: Program, fd: number, flags: number): Answer =>
  p.call("fd_fdstat_set_flags", fd, flags)
const closing = (p: Program, path = "/etc"): Answer => open(p, path, { flags: Open.CLOEXEC })
/** As the host opens the root for a program. */
function openRoot(p: Program, fd = 0): void {
  open(p, "/")
  p.world.words[PROC_BASE + p.task.home * P.WORDS + P.Fds + fd]! |= FD_PREOPEN
}
/** The usual three. */
const standard = (p: Program): Answer[] => [0, 1, 2].map(() => open(p, "/etc"))
/** What a library sees that looks for the directories of the host. */
const looksFrom = (p: Program, first: number, count: number): string =>
  Array.from({ length: count }, (_, i) => p.call("fd_prestat_get", first + i)).join()
/** A program begins that finds its files through the root directory. */
const begins = (p: Program): number => selectedCore(p.kernel).openRoot(p.task.slot)

const AT_EXEC: Cases = {
  "ask of one that closes at exec": { prepare: closing, call: (p) => cloexec(p, 0, ASK) },
  "ask of one that stays open at exec": {
    prepare: (p) => open(p, "/etc"),
    call: (p) => cloexec(p, 0, ASK),
  },
  "ask of one that is not open": {
    call: (p) => [cloexec(p, NOBODY_HAS, ASK), cloexec(p, -1, ASK)].join(),
  },
  "close one at exec": {
    prepare: (p) => [open(p, "/etc"), dup2(p, 0, 1)],
    call: (p) => [cloexec(p, 1, CLOSES), cloexec(p, 0, ASK), cloexec(p, 1, ASK)].join(),
  },
  "keep one open at exec": {
    prepare: closing,
    call: (p) => [cloexec(p, 0, STAYS), cloexec(p, 0, ASK)].join(),
  },
  "close one at exec that is not open": {
    call: (p) => [cloexec(p, NOBODY_HAS, CLOSES), cloexec(p, 5000, STAYS)].join(),
  },
  "close the root of the host at exec": {
    prepare: openRoot,
    call: (p) => [cloexec(p, 0, CLOSES), cloexec(p, 0, ASK)].join(),
  },
}

const FLAGS: Cases = {
  "flags of a file": {
    prepare: (p) => open(p, "/home/u/file", { rights: READ_WRITE, fdflags: FdFlag.APPEND }),
    call: (p) => flagsOf(p, 0),
  },
  "flags of a file that is only read": {
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) => flagsOf(p, 0),
  },
  "flags of a file in a program with threads": {
    needsThreads: true,
    prepare: (p) => [open(p, "/etc/passwd"), thread(p)],
    call: (p) => flagsOf(p, 0),
  },
  "flags of a directory": { prepare: (p) => open(p, "/etc"), call: (p) => flagsOf(p, 0) },
  "flags of the current directory": { call: (p) => flagsOf(p, CWD) },
  "flags of a link that is only a name": {
    prepare: (p) => open(p, "/l1", { flags: Open.PATH, follow: 0 }),
    call: (p) => flagsOf(p, 0),
  },
  "flags of both ends of a pipe": {
    prepare: (p) => [pipe(p), setFlags(p, 1, FdFlag.NONBLOCK)],
    call: (p) => [flagsOf(p, 0), flagsOf(p, 1)].join(),
  },
  "flags of one that is not open": { call: (p) => flagsOf(p, NOBODY_HAS) },
  "flags with a wrong pointer": {
    prepare: (p) => open(p, "/etc"),
    call: (p) => p.call("fd_fdstat_get", 0, { at: FAR }),
  },
  // Each writes a single byte, because a stop could leave a part of several.
  "write at the end from now on": {
    prepare: (p) => [open(p, "/home/u/file", { rights: READ_WRITE }), dup2(p, 0, 1)],
    call: (p) => [setFlags(p, 0, FdFlag.APPEND), p.write(1, 1)].join(),
  },
  "write where the position is from now on": {
    prepare: (p) => open(p, "/home/u/file", { rights: READ_WRITE, fdflags: FdFlag.APPEND }),
    call: (p) => [setFlags(p, 0, FdFlag.NONBLOCK), p.write(0, 1)].join(),
  },
  "a pipe that never waits": {
    prepare: (p) => pipe(p),
    call: (p) => [setFlags(p, 0, FdFlag.NONBLOCK), p.read(0, 10)].join(),
  },
  "a file that saves each write still does with other flags": {
    prepare: (p) => open(p, "/home/u/file", { rights: READ_WRITE, fdflags: FdFlag.SYNC }),
    call: (p) => [setFlags(p, 0, FdFlag.NONBLOCK), flagsOf(p, 0)].join(),
  },
  "flags that there are not": { prepare: (p) => pipe(p), call: (p) => setFlags(p, 0, 0xfa) },
  "set flags of one that is not open": { call: (p) => setFlags(p, NOBODY_HAS, FdFlag.APPEND) },
}

const RENUMBER: Cases = {
  "move one to the number of another": {
    isInPieces: true,
    prepare: (p) => [closing(p), open(p, "/open/a")],
    call: (p) => p.call("fd_renumber", 0, 1),
  },
  "move one to another of the same file": {
    isInPieces: true,
    prepare: (p) => [open(p, "/etc"), dup2(p, 0, 1)],
    call: (p) => p.call("fd_renumber", 0, 1),
  },
  "move one to where the last of an unlinked file is": {
    isInPieces: true,
    prepare: (p) => {
      open(p, "/etc")
      open(p, MINE, CREATE)
      unlink(p, MINE)
    },
    call: (p) => p.call("fd_renumber", 0, 1),
  },
  "move one to its own number": {
    prepare: (p) => closing(p),
    call: (p) => p.call("fd_renumber", 0, 0),
  },
  "move one to a number that is not open": {
    prepare: (p) => open(p, "/etc"),
    call: (p) => [p.call("fd_renumber", 0, NOBODY_HAS), p.call("fd_renumber", 0, 5000)].join(),
  },
  "move one that is not open": {
    prepare: (p) => [open(p, "/etc"), open(p, "/open/a"), close(p, 0)],
    call: (p) => [p.call("fd_renumber", 0, 1), p.call("fd_renumber", 0, 0)].join(),
  },
}

/** A child waits for what comes out of the pipe, and nobody but the caller can write into it. */
function awaited(p: Program): void {
  pipe(p)
  as(p, childOf(p), () => {
    close(p, 1)
    p.read(0, 100)
  })
}
const copy = (p: Program, fd: number, from: number, flags = 0): Answer =>
  p.call("fd_dup", fd, from, flags)
/**
 * The caller is in a call that uses the files of both descriptors, which are closed by now. The core only keeps the files of a call
 * that it makes itself, so there is no request for this.
 */
const usedByCall = (p: Program, first: number, second: number): void =>
  leaveToCall(p.world, p.task.slot, [first, second])
const ENDS: Cases = {
  // One is the last end of a pipe, which has to tell the other end.
  "let go of the two files of a call": {
    prepare: (p) => {
      awaited(p)
      open(p, "/etc")
      usedByCall(p, 1, 2)
    },
    call: (p) => p.world.programs.releaseFiles(p.task.slot),
  },
  "close the end of a pipe that somebody waits for": {
    isInPieces: true,
    prepare: awaited,
    call: (p) => close(p, 1),
  },
  // The disk Worker may take its row back then, and hears of it. A name leaves memory only while nobody has the file open, so it was
  // opened by another one, which is gone since.
  "close the last of a file whose name is only on the disk": {
    isInPieces: true,
    prepare: (p) => {
      const { files } = p.world
      p.call("path_create_directory", CWD, "/open/place")
      open(p, MINE, CREATE)
      close(p, 0)
      p.call("path_link", CWD, 0, MINE, CWD, "/open/place/other")
      allSaved(p)
      if (files.w[Head.DURABLE] !== Durable.NO) forgetName(p.world, "/open/place")
      open(p, MINE)
      unlink(p, MINE)
      allSaved(p)
    },
    call: (p) => close(p, 0),
  },
  "copy a file onto the end of a pipe that somebody waits for": {
    isInPieces: true,
    prepare: (p) => [awaited(p), open(p, "/etc")],
    call: (p) => dup2(p, 2, 1),
  },
  "copy a file onto the end of a pipe, for this program only": {
    isInPieces: true,
    prepare: (p) => [pipe(p), open(p, "/etc")],
    call: (p) => copy(p, 2, 1, DupFlag.EXACT | DupFlag.CLOEXEC),
  },
  "copy one end of a pipe onto the other": {
    isInPieces: true,
    prepare: (p) => [pipe(p), p.write(1, 5000)],
    call: (p) => dup2(p, 1, 0),
  },
  "move a file to the last end of a pipe": {
    isInPieces: true,
    prepare: (p) => [awaited(p), open(p, "/etc")],
    call: (p) => p.call("fd_renumber", 2, 1),
  },
  "begin a program that a pipe is closed for": {
    isInPieces: true,
    prepare: (p) => [awaited(p), cloexec(p, 1, CLOSES)],
    call: (p) => p.world.programs.prepareExec(p.task.slot),
  },
  "close a file while somebody has a lock": {
    isInPieces: true,
    prepare: (p) => [somebodyLocks(p), open(p, "/open/a")],
    call: (p) => close(p, 0),
  },
  "copy a file onto another while somebody has a lock": {
    isInPieces: true,
    prepare: (p) => [somebodyLocks(p), open(p, "/open/a"), open(p, "/etc")],
    call: (p) => dup2(p, 0, 1),
  },
  // The thread keeps the file for its call, and Rust has read it when it finds that it can't let go of it.
  "read a file in a thread while somebody has a lock": {
    needsThreads: true,
    isInPieces: true,
    prepare: (p) => {
      open(p, "/open/long", CREATE)
      p.write(0, 20_000)
      close(p, 0)
      somebodyLocks(p)
      open(p, "/open/long")
      thread(p)
    },
    call: (p) => p.read(0, 20_000),
  },
}
const COPIES: Cases = {
  "copy one that is not open": {
    call: (p) => [copy(p, NOBODY_HAS, 0), copy(p, -1, 0), dup2(p, NOBODY_HAS, 1)].join(),
  },
  "copy one to where no number is": {
    prepare: (p) => open(p, "/etc"),
    call: (p) => [copy(p, 0, -1), copy(p, 0, 5000), dup2(p, 0, -1), dup2(p, 0, 5000)].join(),
  },
  "copy one onto itself": { prepare: (p) => open(p, "/etc"), call: (p) => dup2(p, 0, 0) },
  "copy one when no number is free": {
    prepare: (p) => {
      open(p, "/etc")
      p.setProcessWord(p.task.slot, P.FileLimit, 1)
    },
    call: (p) => copy(p, 0, 0),
  },
}

const UMASK: Cases = {
  "another umask": {
    call: (p) => [p.call("umask", 0o027), open(p, "/open/fresh", CREATE)].join(),
  },
  "a umask with other bits": { call: (p) => [p.call("umask", 0o7777), p.call("umask", 0)].join() },
  "the umask of a thread": {
    prepare: (p) => as(p, p.task, () => thread(p)),
    call: (p) => p.call("umask", 0o077),
  },
  "a umask with a wrong pointer": {
    call: (p) => p.call("umask", 0o077, { at: FAR + 6 }),
  },
}

/** `posix_fadvise`: how the program will read, and one number more than there are. */
const [WILL_NEED, NO_ADVICE] = [3, 6] as const
const advise = (p: Program, fd: number, advice: number = WILL_NEED): Answer =>
  p.call("fd_advise", fd, 0, 4096, advice)
const ADVICE: Cases = {
  "say how a file will be read": {
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) => [advise(p, 0), advise(p, 0, NO_ADVICE), advise(p, 0, -1)].join(),
  },
  "say how a directory will be read": {
    prepare: (p) => open(p, "/etc"),
    call: (p) => advise(p, 0),
  },
  "say how one will be read that is not open": {
    call: (p) => [advise(p, NOBODY_HAS), advise(p, -1, NO_ADVICE)].join(),
  },
}

/** Its name is `/`. */
const NAME_BYTES = 1
const HOST: Cases = {
  "what the host has opened": {
    prepare: openRoot,
    call: (p) => p.call("fd_prestat_get", 0),
  },
  "the name of what the host has opened": {
    prepare: openRoot,
    call: (p) =>
      [0, NAME_BYTES, NAME_BYTES + 7].map((room) => p.call("fd_prestat_dir_name", 0, room)).join(),
  },
  "what the program itself has opened is not the host's": {
    prepare: (p) => [openRoot(p), open(p, "/")],
    call: (p) =>
      [1, NOBODY_HAS, -1]
        .flatMap((fd) => [
          p.call("fd_prestat_get", fd),
          p.call("fd_prestat_dir_name", fd, NAME_BYTES),
        ])
        .join(),
  },
  "what the program was given before the root of the host": {
    prepare: (p) => [standard(p), open(p, "/home/u/file"), openRoot(p, 4)],
    call: (p) =>
      [0, 3]
        .map((fd) => [looksFrom(p, fd, 3), p.call("fd_prestat_dir_name", fd, NAME_BYTES)])
        .join(),
  },
  "a program begins without the root of the host": {
    prepare: standard,
    call: (p) => [begins(p), looksFrom(p, 3, 2)].join(),
  },
  "a program begins with a file where the root of the host was": {
    prepare: (p) => [standard(p), open(p, "/home/u/file")],
    call: (p) => [begins(p), looksFrom(p, 3, 3)].join(),
  },
  "a program begins with the root of the host": {
    prepare: (p) => [standard(p), openRoot(p, 3)],
    call: (p) => [begins(p), looksFrom(p, 3, 2)].join(),
  },
  "a program begins with the root of the host behind a free number": {
    prepare: (p) => [standard(p), open(p, "/etc"), openRoot(p, 4), close(p, 3)],
    call: (p) => [begins(p), looksFrom(p, 3, 3)].join(),
  },
  "what the host has opened, with a wrong pointer": {
    prepare: openRoot,
    call: (p) =>
      [
        p.call("fd_prestat_get", 0, { at: FAR + 6 }),
        p.call("fd_prestat_dir_name", 0, { at: FAR, length: NAME_BYTES }),
        p.call("fd_prestat_get", NOBODY_HAS, { at: FAR + 6 }),
      ].join(),
  },
}

export const DESCRIPTOR_CASES: Cases = joined(
  AT_EXEC,
  FLAGS,
  RENUMBER,
  ENDS,
  COPIES,
  UMASK,
  ADVICE,
  HOST,
)
