/** Stands in front of the calls with a path that the core in TypeScript makes, and goes on with them in the folder. */
import { EEXIST, EPERM, EROFS, Open } from "../../../abi/wire.ts"
import type { SeldomCalls } from "../../../calls/seldom.ts"
import type { CombinedCalls } from "../../../core.ts"
import { FD_CLOEXEC } from "../../../tables/layout.ts"
import { changeMode, changeTimes, cutAt } from "../attributes.ts"
import { Changes } from "../changes.ts"
import { accessOf, roomOf, statOf, textOfLink } from "../names.ts"
import { openOften, Opening } from "../opening.ts"
import type { Paths } from "../paths.ts"
import { LastNames } from "./last-names.ts"

export function addPathCalls(calls: CombinedCalls, paths: Paths): void {
  const names = new LastNames(calls, paths)
  addLooking(calls, paths)
  addOpening(calls, paths)
  addNames(calls, names, new Changes(paths.open.computer))
  addAttributes(calls, paths)
}

function addLooking(calls: CombinedCalls, paths: Paths): void {
  const { computer } = paths.open
  /** The kernel's `access` asks `stat`, and then has to hear that a path leads here. */
  let isAccess = false
  const stat = calls.stat.bind(calls)
  calls.stat = (p, dirfd, path, follow, out) => {
    const own = (next: string): number => stat(p, dirfd, next, follow, out)
    return isAccess ? own(path) : paths.through(p.home, path, own, statOf(follow, out))
  }
  const access = calls.access.bind(calls)
  function accessInTables(...asked: Parameters<typeof access>): number {
    isAccess = true
    try {
      return access(...asked)
    } finally {
      isAccess = false
    }
  }
  calls.access = (p, dirfd, path, mode, follow) => {
    const own = (next: string): number => accessInTables(p, dirfd, next, mode, follow)
    return paths.through(p.home, path, own, accessOf(computer, follow, mode))
  }
  const readlink = calls.readlink.bind(calls)
  calls.readlink = (p, dirfd, path) => {
    const own = (next: string): string | number => readlink(p, dirfd, next)
    return paths.through<string | number>(p.home, path, own, textOfLink(computer))
  }
  const room = calls.room.bind(calls)
  calls.room = (p, dirfd, path, follow, out) => {
    const own = (next: string): number => room(p, dirfd, next, follow, out)
    return paths.through(p.home, path, own, roomOf(computer, follow, out))
  }
}

function addOpening(calls: CombinedCalls, paths: Paths): void {
  const opening = new Opening(paths.open, paths.core)
  const openIn = calls.openIn.bind(calls)
  calls.openIn = (p, dir, path, follow, oflags, access, fdflags, mode, fdBits = 0) => {
    const closes = (fdBits & FD_CLOEXEC) !== 0 ? Open.CLOEXEC : 0
    const order = { oflags: oflags | closes, access, fdflags, mode }
    const own = (next: string): number =>
      openIn(p, dir, next, follow, oflags, access, fdflags, mode, fdBits)
    return openOften(order, () => paths.through(p.home, path, own, opening.file(order, follow)))
  }
  const enter = calls.enter.bind(calls)
  calls.enter = (slot, dir, path) =>
    paths.through(slot, path, (next) => enter(slot, dir, next), opening.directory)
}

function addNames(calls: CombinedCalls, names: LastNames, changes: Changes): void {
  const mkdir = calls.mkdir.bind(calls)
  calls.mkdir = (p, dirfd, path, mode) => {
    const own = (next: string): number => mkdir(p, dirfd, next, mode)
    return names.one(p, { dirfd, path }, own, (at) => changes.mkdir(at, mode))
  }
  const symlink = calls.symlink.bind(calls)
  calls.symlink = (p, text, dirfd, path) => {
    const own = (next: string): number => symlink(p, text, dirfd, next)
    return names.one(p, { dirfd, path }, own, (at) => changes.symlink(at, text))
  }
  const rmdir = calls.rmdir.bind(calls)
  calls.rmdir = (p, dirfd, path) => {
    const own = (next: string): number => rmdir(p, dirfd, next)
    return names.one(p, { dirfd, path }, own, (at) => changes.rmdir(at))
  }
  const unlink = calls.unlink.bind(calls)
  calls.unlink = (p, dirfd, path) => {
    const own = (next: string): number => unlink(p, dirfd, next)
    return names.one(p, { dirfd, path }, own, (at) => changes.unlink(at))
  }
  const link = calls.link.bind(calls)
  calls.link = (p, fromFd, from, follow, toFd, to) => {
    const own = (one: string, other: string): number => link(p, fromFd, one, follow, toFd, other)
    const [first, second] = [
      { dirfd: fromFd, path: from },
      { dirfd: toFd, path: to },
    ]
    return names.two(p, first, second, own, (one, other) => changes.link(one, other))
  }
  const rename = calls.rename.bind(calls)
  calls.rename = (p, fromFd, from, toFd, to) => {
    const own = (one: string, other: string): number => rename(p, fromFd, one, toFd, other)
    const [first, second] = [
      { dirfd: fromFd, path: from },
      { dirfd: toFd, path: to },
    ]
    return names.two(p, first, second, own, (one, other) => changes.rename(one, other))
  }
}

function addAttributes(calls: CombinedCalls, paths: Paths): void {
  const { files } = calls
  const { computer } = paths.open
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
}
/** Those that hardly any program makes. */
export function seldomWithPaths(
  calls: CombinedCalls,
  paths: Paths,
  own: SeldomCalls,
): Pick<SeldomCalls, "setPathTimes" | "truncatePath"> {
  const { computer } = paths.open
  return {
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
  }
}
