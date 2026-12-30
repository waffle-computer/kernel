/**
 * Calls that lead into a directory whose files are not in the tables. Whoever knows those files makes them, but for those that only ask what
 * the tables say of an open file, and for its end.
 */
import { endProcess } from "../processes.ts"
import { ENOTSUP, SetTime, Whence } from "../../../kernel/abi/wire.ts"
import { Access } from "../../../kernel/tables/layout.ts"
import { Ctl } from "../../../kernel/tables/events.ts"
import { Ioctl } from "../../../kernel/tables/termios.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import {
  FOLDER,
  mountOutside,
  mountProc,
  openInFolder,
  refuseThere,
  withKind,
} from "../core/outside.ts"
import { childOf, type Cases, close, CREATE, CWD, dup2, joined, open, stat } from "./case.ts"
import type { Answer, Program } from "./program.ts"

const ROOM = 100
/** By which locks know the file that is open. */
const NUMBER = 7
/** The next free descriptor after 0, and 16 bytes of `struct epoll_event`. */
const EPOLL = 1
const EVENT = new Uint8Array(16)
/** What `flock` can do. */
const Flock = { EXCLUSIVE: 2, UNLOCK: 8 } as const
/** What `fd_lock` can do: ask who has a lock, and take one at once for the process or for the open file. */
const Lock = { ASK: 0, TAKE: 1, TAKE_FOR_FILE: 4 } as const
/** What `fd_statfs` tells. */
const ROOM_BYTES = 88
/** More than one call moves at once. */
const LONG = 100_000
/** What `poll_oneoff` can wait for, and where its question says that. */
const Awaited = { READ: 1, WRITE: 2 } as const
const QUESTION_BYTES = 48
const AWAITED = 8
withKind()

/** The directory of the caller and what is open as 0 are there, and links of `/proc` say so. */
function amongThem({ world }: Program): void {
  mountProc(world.root)
  const folder = mountOutside(world.files)
  openInFolder(world, folder)
  openInFolder(world, folder, { fd: 0, number: NUMBER })
}
/** What is open as 0 is there, to read and write. */
function writable({ world }: Program): void {
  const access = Access.Read | Access.Write
  openInFolder(world, mountOutside(world.files), { fd: 0, access, number: NUMBER })
}
/** An `epoll` is open as well. */
function watching(p: Program): void {
  amongThem(p)
  const epoll = p.call("epoll_create1", 0)
  if (epoll !== EPOLL) throw new Error(`epoll_create1: ${epoll}`)
}
const mounted = (p: Program): unknown => mountOutside(p.world.files)
const rename = (p: Program, from: string, to: string): Answer =>
  p.call("path_rename", CWD, from, CWD, to)
const link = (p: Program, from: string, to: string): Answer =>
  p.call("path_link", CWD, 0, from, CWD, to)
const readlink = (p: Program, path: string): Answer => p.call("path_readlink", CWD, path, ROOM)
/** Asks once about descriptor 0. */
function poll(p: Program, awaited: number): Answer {
  const question = new Uint8Array(QUESTION_BYTES)
  question[AWAITED] = awaited
  return p.call("poll_oneoff", question, 1)
}

/**
 * Rust asks whoever knows the files for these, who refuses here. TypeScript answers whatever it can say without anybody who knows them, so only
 * the tables are compared: all of them stay as they were.
 */
const CALLS: Cases = {
  "look at a directory whose files are elsewhere": {
    prepare: mounted,
    call: (p) => stat(p, FOLDER),
  },
  "open a file that is elsewhere, through a link": {
    prepare: mounted,
    call: (p) => open(p, "/up/../../open/d/a"),
  },
  "make a file elsewhere": {
    prepare: mounted,
    call: (p) => open(p, `${FOLDER}/new`, CREATE),
  },
  "open from the working directory, which is elsewhere": {
    prepare: amongThem,
    call: (p) => open(p, "a"),
  },
  "open from an open directory that is elsewhere": {
    prepare: amongThem,
    call: (p) => open(p, "../a", { dir: 0 }),
  },
  "look at the directory of a process, which is elsewhere": {
    prepare: amongThem,
    call: (p) => stat(p, "/proc/self/cwd"),
  },
  "read the link to a directory that is elsewhere": {
    prepare: amongThem,
    call: (p) => readlink(p, "/proc/self/cwd"),
  },
  "open below the link to an open directory that is elsewhere": {
    prepare: amongThem,
    call: (p) => open(p, "/proc/self/fd/0/a"),
  },
  "read the link to an open file that is elsewhere": {
    prepare: amongThem,
    call: (p) => readlink(p, "/proc/self/fd/0"),
  },
  "look at an open file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_filestat_ext", 0, STAT_BYTES),
  },
  "read a file that is elsewhere": { prepare: amongThem, call: (p) => p.read(0, 10) },
  "read at a place in a file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.readAt(0, 3, 10),
  },
  "read a long piece of a file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.read(0, LONG),
  },
  "read nothing from a file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.read(0, 0),
  },
  "read a file that is elsewhere into two pieces": {
    prepare: amongThem,
    call: (p) => p.read(0, 10, 20),
  },
  "write a file that is elsewhere": { prepare: writable, call: (p) => p.write(0, 10) },
  "write at a place in a file that is elsewhere": {
    prepare: writable,
    call: (p) => p.writeAt(0, 3, 10),
  },
  "make an open file that is elsewhere longer": {
    prepare: writable,
    call: (p) => p.call("fd_filestat_set_size", 0, 10),
  },
  "make a file that is elsewhere longer": {
    prepare: mounted,
    call: (p) => p.call("path_truncate", CWD, `${FOLDER}/a`, 10),
  },
  "rename a file that is elsewhere": {
    prepare: mounted,
    call: (p) => rename(p, `${FOLDER}/a`, "/open/new"),
  },
  "rename a file to a name that is elsewhere": {
    prepare: mounted,
    call: (p) => rename(p, "/open/a", `${FOLDER}/new`),
  },
  "rename a file from one name that is elsewhere to another one": {
    prepare: mounted,
    call: (p) => rename(p, `${FOLDER}/a`, `${FOLDER}/b/new`),
  },
  "rename a file that is elsewhere to a name in a directory that isn't there": {
    prepare: mounted,
    call: (p) => rename(p, `${FOLDER}/a`, "/open/nowhere/new"),
  },
  "give a file that is elsewhere a second name": {
    prepare: mounted,
    call: (p) => link(p, `${FOLDER}/a`, "/open/new"),
  },
  "give a file a second name that is elsewhere": {
    prepare: mounted,
    call: (p) => link(p, "/open/a", `${FOLDER}/new`),
  },
  "ask a file that is elsewhere how much there is to read": {
    prepare: amongThem,
    call: (p) => p.call("tty_ioctl", 0, Ioctl.FIONREAD, new Uint8Array(4)),
  },
  "move in a file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_seek", 0, 3, Whence.SET),
  },
  "list a directory that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_readdir", 0, ROOM, 0),
  },
  "work in an open directory that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fchdir", 0),
  },
  "ask for the working directory, which is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("getcwd", ROOM),
  },
  "cut a file that is elsewhere": {
    prepare: writable,
    call: (p) => p.call("fd_filestat_set_size", 0, 3),
  },
  "cut a file that is elsewhere and open to read": {
    prepare: amongThem,
    call: (p) => p.call("fd_filestat_set_size", 0, 5),
  },
  "ask for the room where a file is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_statfs", 0, ROOM_BYTES),
  },
  "take a file that is elsewhere for a terminal": {
    prepare: amongThem,
    call: (p) => p.call("tty_ioctl", 0, Ioctl.TCGETS),
  },
  "save a file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_sync", 0),
  },
  "give a file that is elsewhere other times": {
    prepare: amongThem,
    call: (p) => p.call("fd_filestat_set_times", 0, 1, 1, SetTime.MTIME),
  },
  "give a file that is elsewhere another mode": {
    prepare: amongThem,
    call: (p) => p.call("fd_filestat_set_mode", 0, 0o600),
  },
}
/** What the tables say is enough for these. */
const IN_TABLES: Cases = {
  "poll a file that is elsewhere, to read": {
    prepare: amongThem,
    call: (p) => poll(p, Awaited.READ),
  },
  "poll a file that is elsewhere, to write": {
    prepare: amongThem,
    call: (p) => poll(p, Awaited.WRITE),
  },
  "watch a file that is elsewhere": {
    prepare: watching,
    call: (p) => p.call("epoll_ctl", EPOLL, Ctl.ADD, 0, EVENT),
  },
  "watch a file that is elsewhere no more": {
    prepare: watching,
    call: (p) => p.call("epoll_ctl", EPOLL, Ctl.DEL, 0, EVENT),
  },
  "write a file that is elsewhere and open to read": {
    prepare: amongThem,
    call: (p) => p.write(0, 10),
  },
  "write a long piece to a file that is elsewhere and open to read": {
    prepare: amongThem,
    call: (p) => p.write(0, LONG),
  },
  "write at a place in a file that is elsewhere and open to read": {
    prepare: amongThem,
    call: (p) => p.writeAt(0, 3, 10),
  },
  "say how a file that is elsewhere will be read": {
    prepare: amongThem,
    call: (p) => p.call("fd_advise", 0, 0, 10, 0),
  },
  "have a file that is elsewhere twice": {
    prepare: amongThem,
    call: (p) => dup2(p, 0, 5),
  },
  "fork with a file that is elsewhere": {
    prepare: amongThem,
    call: (p) => childOf(p).pid,
  },
}
/** The tables say by which number locks know the file. */
const LOCKS: Cases = {
  "lock a file that is elsewhere": {
    prepare: writable,
    call: (p) => p.call("fd_flock", 0, Flock.EXCLUSIVE),
  },
  "lock a part of a file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_lock", 0, Lock.TAKE, LockMode.READ, Whence.SET, 0, 1),
  },
  "lock a part of a file that is elsewhere for the open file": {
    prepare: writable,
    call: (p) => p.call("fd_lock", 0, Lock.TAKE_FOR_FILE, LockMode.WRITE, Whence.SET, 0, 0),
  },
  "ask who has a lock on a file that is elsewhere": {
    prepare(p) {
      amongThem(p)
      p.call("fd_lock", 0, Lock.TAKE_FOR_FILE, LockMode.READ, Whence.SET, 3, 0)
    },
    call: (p) => p.call("fd_lock", 0, Lock.ASK, LockMode.WRITE, Whence.SET, 0, 0),
  },
  "give up the lock on a file that is elsewhere": {
    prepare(p) {
      writable(p)
      p.call("fd_flock", 0, Flock.EXCLUSIVE)
    },
    call: (p) => p.call("fd_flock", 0, Flock.UNLOCK),
  },
}
/** What stands for them in the tables goes without anybody who knows the files. */
const ENDS: Cases = {
  // Rust tells whoever knows the file after the change, and the row is free only then. `core/told.ts` has every stop in between.
  "leave a directory that is elsewhere": {
    isInPieces: true,
    prepare: amongThem,
    call: (p) => p.call("chdir", "/"),
  },
  // Rust empties the descriptor first, and the row of the process says that the rest is still to be done.
  "close a file that is elsewhere": {
    isInPieces: true,
    prepare: amongThem,
    call: (p) => close(p, 0),
  },
  "put a copy of a file that is elsewhere in its place": {
    isInPieces: true,
    prepare: (p) => {
      amongThem(p)
      dup2(p, 0, 5)
    },
    call: (p) => dup2(p, 5, 0),
  },
  "end in a directory that is elsewhere, with a file open there": {
    isLost: true,
    prepare: amongThem,
    call: (p) => endProcess(p.kernel, p.task.slot, 0),
  },
}
export const ELSEWHERE_CASES: Cases = joined(
  Object.fromEntries(
    Object.entries(CALLS).map(([name, each]) => [
      name,
      {
        ...each,
        call(p: Program): unknown {
          refuseThere(p.world)
          const answer = each.call(p)
          p.bytes.fill(0)
          const isRefused = answer === ENOTSUP || answer === -ENOTSUP
          return p.kernel.core && !isRefused ? `it isn't asked: ${String(answer)}` : undefined
        },
      },
    ]),
  ),
  IN_TABLES,
  LOCKS,
  ENDS,
)
