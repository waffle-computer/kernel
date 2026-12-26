/**
 * Calls that lead into a directory whose files are not in the tables. Rust leaves each of them to whoever knows those files, but for
 * the end of an open file.
 */
import { SetTime, Whence } from "../../../kernel/abi/wire.ts"
import { Access, Ctl, Ioctl, STAT_BYTES } from "../core.ts"
import { FOLDER, mountOutside, mountProc, openInFolder, withKind } from "../core/outside.ts"
import { type Cases, close, CREATE, CWD, open, stat } from "./case.ts"
import type { Answer, Program } from "./program.ts"

const ROOM = 100
/** The next free descriptor after 0, and 16 bytes of `struct epoll_event`. */
const EPOLL = 1
const EVENT = new Uint8Array(16)
withKind()

/** The directory of the caller and what is open as 0 are there, and links of `/proc` say so. */
function amongThem({ world }: Program): void {
  mountProc(world.root)
  const folder = mountOutside(world.files)
  openInFolder(world, folder)
  openInFolder(world, folder, 0)
}
/** What is open as 0 is there, to read and write. */
function writable({ world }: Program): void {
  openInFolder(world, mountOutside(world.files), 0, Access.Read | Access.Write)
}
/** An `epoll` is open as well. */
function watching(p: Program): void {
  amongThem(p)
  const epoll = p.call("epoll_create1", 0)
  if (epoll !== EPOLL) throw new Error(`epoll_create1: ${epoll}`)
}
const mounted = (p: Program): unknown => mountOutside(p.world.files)
const readlink = (p: Program, path: string): Answer => p.call("path_readlink", CWD, path, ROOM)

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
  "ask for the flags of an open file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.call("fd_fdstat_get", 0),
  },
  "read a file that is elsewhere": { prepare: amongThem, call: (p) => p.read(0, 10) },
  "read at a place in a file that is elsewhere": {
    prepare: amongThem,
    call: (p) => p.readAt(0, 3, 10),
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
  "save a file that is elsewhere": { prepare: amongThem, call: (p) => p.call("fd_sync", 0) },
  "give a file that is elsewhere other times": {
    prepare: amongThem,
    call: (p) => p.call("fd_filestat_set_times", 0, 1, 1, SetTime.MTIME),
  },
  "give a file that is elsewhere another mode": {
    prepare: amongThem,
    call: (p) => p.call("fd_filestat_set_mode", 0, 0o600),
  },
  "watch a file that is elsewhere": {
    prepare: watching,
    call: (p) => p.call("epoll_ctl", EPOLL, Ctl.ADD, 0, EVENT),
  },
  "watch a file that is elsewhere no more": {
    prepare: watching,
    call: (p) => p.call("epoll_ctl", EPOLL, Ctl.DEL, 0, EVENT),
  },
}
/** What stands for them in the tables goes without anybody who knows the files. */
const ENDS: Cases = {
  // Rust empties the descriptor first, and the row of the process says that the rest is still to be done.
  "close a file that is elsewhere": {
    isInPieces: true,
    prepare: amongThem,
    call: (p) => close(p, 0),
  },
  "end in a directory that is elsewhere, with a file open there": {
    isLost: true,
    prepare: amongThem,
    call: (p) => p.kernel.end(p.task.slot, 0),
  },
}
export const ELSEWHERE_CASES: Cases = {
  ...Object.fromEntries(
    Object.entries(CALLS).map(([name, each]) => [name, { ...each, notInRust: true }]),
  ),
  ...ENDS,
}
