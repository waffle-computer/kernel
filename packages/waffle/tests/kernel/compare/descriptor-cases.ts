/** Calls that ask about descriptors and change them, and `umask`. */
import { FdFlag, Open } from "../../../kernel/abi/wire.ts"
import { FD_PREOPEN, P, PROC_BASE } from "../core.ts"
import {
  as,
  type Cases,
  close,
  CREATE,
  CWD,
  dup2,
  open,
  pipe,
  READ_WRITE,
  thread,
  unlink,
} from "./case.ts"
import type { Answer, Program } from "./program.ts"

const NOBODY_HAS = 9
const FAR = 0xffff_fff8
/** What `fd_cloexec` does. */
const [STAYS, CLOSES, ASK] = [0, 1, 2] as const
const cloexec = (p: Program, fd: number, mode: number): Answer => p.call("fd_cloexec", fd, mode)
const flagsOf = (p: Program, fd: number): Answer => p.call("fd_fdstat_get", fd)
const setFlags = (p: Program, fd: number, flags: number): Answer =>
  p.call("fd_fdstat_set_flags", fd, flags)
const closing = (p: Program, path = "/etc"): Answer => open(p, path, { flags: Open.CLOEXEC })
/** As the host opens the root for a program. */
function openRoot(p: Program): void {
  open(p, "/")
  p.world.words[PROC_BASE + p.task.home * P.WORDS + P.Fds]! |= FD_PREOPEN
}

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
    notInRust: true,
    prepare: (p) => open(p, "/etc"),
    call: (p) => p.call("fd_fdstat_get", 0, { at: FAR }),
  },
  // Each writes 8 bytes, which are there at once, or a stop could leave a part of them.
  "write at the end from now on": {
    prepare: (p) => [open(p, "/home/u/file", { rights: READ_WRITE }), dup2(p, 0, 1)],
    call: (p) => [setFlags(p, 0, FdFlag.APPEND), p.write(1, 8)].join(),
  },
  "write where the position is from now on": {
    prepare: (p) => open(p, "/home/u/file", { rights: READ_WRITE, fdflags: FdFlag.APPEND }),
    call: (p) => [setFlags(p, 0, FdFlag.NONBLOCK), p.write(0, 8)].join(),
  },
  "a pipe that never waits": {
    prepare: (p) => pipe(p),
    call: (p) => [setFlags(p, 0, FdFlag.NONBLOCK), p.read(0, 10)].join(),
  },
  "flags that there are not": { prepare: (p) => pipe(p), call: (p) => setFlags(p, 0, 0xfa) },
  "set flags of one that is not open": { call: (p) => setFlags(p, NOBODY_HAS, FdFlag.APPEND) },
}

const RENUMBER: Cases = {
  "move one to the number of another": {
    prepare: (p) => [closing(p), open(p, "/open/a")],
    call: (p) => p.call("fd_renumber", 0, 1),
  },
  "move one to another of the same file": {
    prepare: (p) => [open(p, "/etc"), dup2(p, 0, 1)],
    call: (p) => p.call("fd_renumber", 0, 1),
  },
  "move one to where the last of an unlinked file is": {
    prepare: (p) => {
      open(p, "/etc")
      open(p, "/open/new", CREATE)
      unlink(p, "/open/new")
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
    notInRust: true,
    call: (p) => p.call("umask", 0o077, { at: FAR + 6 }),
  },
}

export const DESCRIPTOR_CASES: Cases = { ...AT_EXEC, ...FLAGS, ...RENUMBER, ...UMASK }
