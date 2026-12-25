/** Calls on files, names and descriptors. */
import { FdFlag, Open } from "../../../kernel/abi/wire.ts"
import { DupFlag, FOLLOW, STAT_BYTES } from "../core.ts"
import { FOLDER, mountOutside, openInFolder, withKind } from "../core/outside.ts"
import { LONG } from "../world.ts"
import {
  type Cases,
  close,
  CREATE,
  CWD,
  dup2,
  GROUP,
  open,
  OWNER,
  pipe,
  READ_WRITE,
  stat,
  STRANGER,
  unlink,
} from "./case.ts"

const FAR = 0xffff_fff0
const NOBODY_HAS = 60
const MOST_FDS = 1024
withKind()

export const FILE_CASES: Cases = {
  "open a file": { call: (p) => open(p.as(OWNER), "/home/u/file") },
  "open a file for writing, through links": {
    call: (p) =>
      open(p.as(OWNER), "/homel/pub/../file", { rights: READ_WRITE, flags: Open.CLOEXEC }),
  },
  "open a file that is not for everybody": { call: (p) => open(p.as(STRANGER), "/home/u/file") },
  "open what is not there": { call: (p) => open(p, "/home/none") },
  "open a loop of links": { notInRust: true, call: (p) => open(p, "/loop1") },
  "open a link and not its file": { call: (p) => open(p, "/l1", { follow: 0 }) },
  "open a directory": { call: (p) => open(p, "/etc", { flags: Open.DIRECTORY }) },
  "open a file as a directory": {
    call: (p) => open(p, "/etc/passwd", { flags: Open.DIRECTORY }),
  },
  "open below a directory": {
    prepare: (p) => open(p, "/home/u"),
    call: (p) => open(p, "pub/../file", { dir: 0 }),
  },
  "open below a file": {
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) => open(p, "x", { dir: 0 }),
  },
  "open a device": { call: (p) => open(p, "/dev/null", { rights: READ_WRITE }) },
  "open a program of the image": { notInRust: true, call: (p) => open(p, "/bin/tool") },
  "open a path outside of the memory": {
    notInRust: true,
    call: (p) => p.call("path_open_mode", CWD, FOLLOW, { at: FAR, length: 100 }, 0, 2, 0, 0, 0),
  },
  "open with no room for the descriptor": {
    notInRust: true,
    call: (p) => p.call("path_open_mode", CWD, FOLLOW, "/etc", 0, 2, 0, 0, 0, { at: FAR }),
  },
  "make a file": { call: (p) => open(p.as(OWNER), "/home/u/fresh", CREATE) },
  "look at a directory whose files are elsewhere": {
    notInRust: true,
    prepare: (p) => mountOutside(p.world.files),
    call: (p) => stat(p, FOLDER),
  },
  "open a file that is elsewhere, through a link": {
    notInRust: true,
    prepare: (p) => mountOutside(p.world.files),
    call: (p) => open(p, "/up/../../open/d/a"),
  },
  "make a file elsewhere": {
    notInRust: true,
    prepare: (p) => mountOutside(p.world.files),
    call: (p) => open(p, `${FOLDER}/new`, CREATE),
  },
  "open from a directory that is elsewhere": {
    notInRust: true,
    prepare: (p) => openInFolder(p.world, mountOutside(p.world.files), 0),
    call: (p) => open(p, "../a", { dir: 0 }),
  },
  "make a file through a link": { call: (p) => open(p.as(OWNER), "/open/new", CREATE) },
  "make a file with a long name": { call: (p) => open(p.as(OWNER), `/open/${LONG}2`, CREATE) },
  "make a file that is there": {
    call: (p) => open(p, "/open/a", { ...CREATE, flags: Open.CREAT | Open.EXCL }),
  },
  "make a file where one was before": {
    prepare: (p) => {
      open(p, "/open/went", CREATE)
      close(p, 0)
      unlink(p, "/open/went")
    },
    call: (p) => open(p.as(OWNER), "/open/other", { ...CREATE, fdflags: FdFlag.APPEND }),
  },
  "empty a file": {
    notInRust: true,
    call: (p) => open(p, "/home/u/file", { flags: Open.TRUNC, rights: READ_WRITE }),
  },
  "look at a file": { call: (p) => stat(p.as(GROUP), "/homel/file") },
  "look at a file in vain": { call: (p) => stat(p.as(STRANGER), "/homel/file") },
  "look at a link": { call: (p) => stat(p, "/l1", 0) },
  "look with little room": {
    notInRust: true,
    call: (p) => p.call("path_filestat_ext", CWD, FOLLOW, "/etc", STAT_BYTES - 8),
  },
  dup: { prepare: (p) => open(p, "/etc"), call: (p) => p.call("dup", 0) },
  "dup to a number or above": {
    prepare: (p) => open(p, "/etc"),
    call: (p) => p.call("fd_dup", 0, 5, DupFlag.CLOEXEC),
  },
  "dup what is not open": { notInRust: true, call: (p) => p.call("dup", NOBODY_HAS) },
  "dup to a number that is too high": {
    notInRust: true,
    prepare: (p) => open(p, "/etc"),
    call: (p) => dup2(p, 0, MOST_FDS),
  },
  "dup onto one that is open elsewhere": {
    prepare: (p) => {
      open(p, "/etc")
      open(p, "/open/a")
      dup2(p, 1, 2)
    },
    call: (p) => dup2(p, 0, 1),
  },
  "dup onto the last of an unlinked file": {
    notInRust: true,
    prepare: (p) => {
      open(p, "/etc")
      open(p, "/open/a")
      unlink(p, "/open/a")
    },
    call: (p) => dup2(p, 0, 1),
  },
  "close one of two": {
    prepare: (p) => {
      open(p, "/etc")
      dup2(p, 0, 1)
    },
    call: (p) => close(p, 0),
  },
  "close the last": { prepare: (p) => open(p, "/open/a"), call: (p) => close(p, 0) },
  "close the last of an unlinked file": {
    notInRust: true,
    prepare: (p) => {
      open(p, "/home/u/file")
      unlink(p, "/home/u/file")
    },
    call: (p) => close(p, 0),
  },
  "close the end of a pipe": { notInRust: true, prepare: (p) => pipe(p), call: (p) => close(p, 1) },
  "close what is not open": { call: (p) => close(p, NOBODY_HAS) },
  "read a file": { prepare: (p) => open(p, "/etc/passwd"), call: (p) => p.read(0, 5000) },
  "read a file into several pieces": {
    prepare: (p) => open(p, "/home/u/file"),
    call: (p) => p.read(0, 100, 0, 3000, 5000),
  },
  "read a file that another process has too": {
    prepare: (p) => {
      open(p, "/etc/passwd")
      p.fork()
    },
    call: (p) => p.read(0, 5000),
  },
  "read a directory": {
    notInRust: true,
    prepare: (p) => open(p, "/etc"),
    call: (p) => p.read(0, 100),
  },
  "read into what is not there": {
    notInRust: true,
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) => p.call("fd_read", 0, FAR, 1, 0),
  },
  "read at a place in a file": {
    notInRust: true,
    prepare: (p) => open(p, "/etc/passwd"),
    call: (p) => p.readAt(0, 3, 10, 5000),
  },
  "read at a place in a pipe": {
    notInRust: true,
    prepare: (p) => {
      pipe(p)
      p.write(1, 101)
    },
    call: (p) => p.readAt(0, 3, 10),
  },
  "read at a place in a file that is elsewhere": {
    notInRust: true,
    prepare: (p) => openInFolder(p.world, mountOutside(p.world.files), 0),
    call: (p) => p.readAt(0, 3, 10),
  },
  "write a file": {
    notInRust: true,
    prepare: (p) => open(p, "/open/a", { rights: READ_WRITE }),
    call: (p) => p.write(0, 100, 5000),
  },
  "write a file that is only read": {
    notInRust: true,
    prepare: (p) => open(p, "/open/a"),
    call: (p) => p.write(0, 100),
  },
  "rename a file onto another": {
    notInRust: true,
    call: (p) => p.call("path_rename", CWD, "/open/a", CWD, "/open/b"),
  },
  "remove a file": { notInRust: true, call: (p) => unlink(p, "/home/u/file") },
}
