/** Calls that change what names stand for, and what a file is that a path leads to. */
import {
  EBADF,
  EBUSY,
  EEXIST,
  EINVAL,
  EISDIR,
  ENOENT,
  ENOTDIR,
  ENOTEMPTY,
  EPERM,
  EROFS,
} from "../../abi/wire.ts"
import { standInFront } from "../../calls/seldom.ts"
import { type CombinedCalls, P } from "../../core.ts"
import { changeMode, changeTimes, cutAt, makeExact } from "./attributes.ts"
import { Type, typeOf } from "./computer.ts"
import { DOTS, type LastNames, type Named, nameOf } from "./last-names.ts"
import type { Mounted, OpenFiles } from "./open-files.ts"
import { NO_TICKET, type Paths } from "./paths.ts"
import { callerOf, isPathOnly } from "./rows.ts"
import type { Entry } from "./walk.ts"

/** What `mkdir` takes from its mode. */
const OF_MKDIR = 0o1777

export function addChanges(
  calls: CombinedCalls,
  paths: Paths,
  names: LastNames,
  open: OpenFiles,
): void {
  const { files, kernel } = calls
  const { computer } = open

  // Names that come

  const mkdir = calls.mkdir.bind(calls)
  calls.mkdir = (p, dirfd, path, mode) => {
    const exact = mode & ~kernel.proc(p.home, P.Umask) & OF_MKDIR
    const own = (next: string): number => mkdir(p, dirfd, next, mode)
    return names.one(p, dirfd, path, own, (at) => refusesNew(at) || newDirectory(at, exact))
  }
  function newDirectory(at: Named, mode: number): number {
    const { over, name } = at
    const errno = computer.mkdir(over.file, nameOf(at), mode)
    if (errno !== 0) return errno
    // It is there, whatever becomes of the rest. Whoever has put something else in its place meanwhile may keep that.
    const file = computer.open(over.file, name)
    if (file < 0) return 0
    const seen = computer.look(file)
    if (typeof seen !== "number" && typeOf(seen) === Type.DIRECTORY)
      makeExact(computer, file, seen, mode)
    computer.close(file)
    return 0
  }
  const symlink = calls.symlink.bind(calls)
  calls.symlink = (p, text, dirfd, path) => {
    const own = (next: string): number => symlink(p, text, dirfd, next)
    const inside = (at: Named): number =>
      refusesNew(at) || computer.symlink(text, at.over.file, nameOf(at))
    return names.one(p, dirfd, path, own, inside)
  }
  const link = calls.link.bind(calls)
  calls.link = (p, fromFd, from, follow, toFd, to) => {
    const own = (one: string, other: string): number => link(p, fromFd, one, follow, toFd, other)
    return names.two(p, { dirfd: fromFd, path: from }, { dirfd: toFd, path: to }, own, linked)
  }
  function linked(from: Named, to: Named): number {
    const isDirectory = isDirectoryAt(from)
    if (typeof isDirectory === "number") return isDirectory
    if (from.hasSlash && !isDirectory) return -ENOTDIR
    const errno = refusesNew(to)
    if (errno !== 0) return errno
    if (isDirectory) return -EPERM
    return computer.link(from.over.file, from.name, to.over.file, nameOf(to))
  }
  function isDirectoryAt({ over, name }: Named): boolean | number {
    if (DOTS.has(name)) return true
    const seen = computer.lookAt(over.file, name)
    return typeof seen === "number" ? seen : typeOf(seen) === Type.DIRECTORY
  }
  /** Why nothing new can get this name, as far as the computer doesn't say so itself. That there is something comes first. */
  function refusesNew({ over, name, mounted, caller }: Named): number {
    if (DOTS.has(name)) return -EEXIST
    const { as, rights } = mounted
    const errno = as.readOnly ? -EROFS : rights.refusesNew(over.seen, caller)
    if (errno === 0) return 0
    const seen = computer.lookAt(over.file, name)
    if (typeof seen !== "number") return -EEXIST
    return seen === -ENOENT ? errno : seen
  }

  // Names that go

  const rmdir = calls.rmdir.bind(calls)
  calls.rmdir = (p, dirfd, path) => {
    const own = (next: string): number => rmdir(p, dirfd, next)
    return names.one(p, dirfd, path, own, (at) => {
      if (DOTS.has(at.name)) return at.name === "." ? -EINVAL : -ENOTEMPTY
      return refusesRemoval(at) || computer.rmdir(at.over.file, nameOf(at))
    })
  }
  const unlink = calls.unlink.bind(calls)
  calls.unlink = (p, dirfd, path) => {
    const own = (next: string): number => unlink(p, dirfd, next)
    return names.one(p, dirfd, path, own, (at) => {
      if (DOTS.has(at.name)) return -EISDIR
      return refusesRemoval(at) || computer.unlink(at.over.file, nameOf(at))
    })
  }
  const rename = calls.rename.bind(calls)
  calls.rename = (p, fromFd, from, toFd, to) => {
    const own = (one: string, other: string): number => rename(p, fromFd, one, toFd, other)
    return names.two(p, { dirfd: fromFd, path: from }, { dirfd: toFd, path: to }, own, renamed)
  }
  function renamed(from: Named, to: Named): number {
    if (DOTS.has(from.name) || DOTS.has(to.name)) return -EBUSY
    const errno = refusesRemoval(from) || refusesReplacing(to)
    return errno || computer.rename(from.over.file, nameOf(from), to.over.file, nameOf(to))
  }
  /** Why the caller can't take this name away, as far as the computer doesn't say so itself. */
  function refusesRemoval({ over, name, mounted: { as, rights }, caller }: Named): number {
    if (as.readOnly) return -EROFS
    if (rights.areComputers(caller)) return 0
    const seen = computer.lookAt(over.file, name)
    return typeof seen === "number" ? seen : rights.refusesRemoval(over.seen, seen, caller)
  }
  /** The same for a name that another file gets, whether there was one or not. */
  function refusesReplacing(at: Named): number {
    const errno = refusesRemoval(at)
    return errno === -ENOENT ? at.mounted.rights.refusesNew(at.over.seen, at.caller) : errno
  }

  // What a path leads to

  const chmod = calls.chmod.bind(calls)
  calls.chmod = (p, dirfd, path, follow, mode) =>
    paths.through(p.home, path, (next) => chmod(p, dirfd, next, follow, mode), {
      follow,
      found: (found) => changeMode(computer, found, mode),
    })
  // Nobody can make a node of the kernel there: not a FIFO, and not the name of a socket.
  const node = files.node.bind(files)
  files.node = (dir, path, ...rest) =>
    paths.through(files.self, path, (next) => node(dir, next, ...rest), {
      follow: false,
      found: () => -EEXIST,
      absent: ({ mounted }) => (mounted.as.readOnly ? -EROFS : -EPERM),
    })
  standInFront(calls, (own) => ({
    chmodOpen(_, p, fd, mode) {
      const file = calls.fileOf(p, fd)
      const ticket = paths.ticketOf(file)
      if (ticket === NO_TICKET) return own.chmodOpen(calls, p, fd, mode)
      if (isPathOnly(kernel, file)) return -EBADF
      const caller = callerOf(kernel, p.home)
      const change = (end: Entry, mounted: Mounted): number =>
        changeMode(computer, { end, mounted, caller }, mode)
      return open.withFile(ticket, change) ?? -EBADF
    },
    setPathTimes: (_, p, dirfd, path, follow, atime, mtime) =>
      paths.through(
        p.home,
        path,
        (next) => own.setPathTimes(calls, p, dirfd, next, follow, atime, mtime),
        { follow, found: (found) => changeTimes(computer, found, atime, mtime) },
      ),
    truncatePath: (_, p, dirfd, path, size) =>
      paths.through(p.home, path, (next) => own.truncatePath(calls, p, dirfd, next, size), {
        follow: true,
        found: (found) => cutAt(computer, found, size),
      }),
  }))
}
