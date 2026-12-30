/** The system calls of `inotify`, as Linux has them, with one bit more: `IN_RECURSIVE` watches a whole tree. */
import { AT_CWD } from "../../abi/calls.ts"
import type { Seat } from "../../abi/placement.ts"
import { EBADF, EFAULT, EINVAL, ENOENT, FT_UNKNOWN, type Guest } from "../../abi/wire.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import type { Files } from "../combined/files.ts"
import type { Kernel } from "../combined/kernel/kernel.ts"
import { F } from "../../tables/layout.ts"
import type { AddedImport } from "../../modules.ts"
import type { Task } from "../../worker/task/task.ts"
import { InodeField as I } from "../../tables/store.ts"
import { Errno, FileType } from "../../tables/files.ts"
import { Kind } from "../../tables/kinds.ts"
import { ALL_CHANGES, Bit } from "../../tables/watches.ts"
import { FileWatches } from "./kernel/watches.ts"

enum Flag {
  CLOEXEC = 1,
  NONBLOCK = 2,
}
const MAY_READ = 4

/** Whoever changes files through `files` tells those who watch, from here on. */
export function watchesOn(kernel: Kernel, files: Files): FileWatches {
  const watches = new FileWatches(kernel, files)
  files.witness = watches
  return watches
}
/** Watch what `path` leads to, for the user that `files` acts for. The lock is held. The number of the watch, or -errno. */
export function watchPath(files: Files, watches: FileWatches, inotify: number, dir: number, path: string, mask: number): number {
  const ino = files.find(dir, path, (mask & Bit.DONT_FOLLOW) === 0)
  if (ino < 0) return ino
  if (mask & Bit.ONLYDIR && files.w[files.at.inode + ino * I.WORDS + I.MODE]! >>> 16 !== FileType.DIR) return -Errno.NOTDIR
  return files.may(ino, MAY_READ) ? watches.add(inotify, ino, mask) : -Errno.ACCES
}

export function addWatchCalls(calls: CombinedCalls, watches: FileWatches): void {
  calls.added[Kind.INOTIFY] = {
    type: FT_UNKNOWN,
    unread: (file) => watches.unread(file),
    read: (p, file, into, nonblock) => watches.read(p.slot, file, nonblock, into),
    write: () => -EBADF,
  }
}

export function watchImports(seat: Seat<Task>, guest: Guest, calls: CombinedCalls, watches: FileWatches): Record<string, AddedImport> {
  const { files, kernel } = calls
  /** The row of an `inotify` descriptor, or -errno. */
  const inotifyOf = (fd: number): number => {
    const file = calls.fileOf(seat.proc, fd)
    if (file < 0) return -EBADF
    return kernel.fileWord(file, F.Kind) === (Kind.INOTIFY as number) ? kernel.fileWord(file, F.Target) : -EINVAL
  }
  return {
    "runtime_fs.inotify_init1": (flags: number) =>
      flags & ~(Flag.CLOEXEC | Flag.NONBLOCK) ? -EINVAL : watches.create(seat.proc.home, (flags & Flag.NONBLOCK) !== 0, (flags & Flag.CLOEXEC) !== 0),
    "runtime_fs.inotify_add_watch": {
      seldom(fd: number, at: number, length: number, mask: number) {
        if ((mask & ALL_CHANGES) === 0) return -EINVAL
        const inotify = inotifyOf(fd)
        if (inotify === -EBADF) return inotify
        if ((mask & Bit.MASK_ADD && mask & Bit.MASK_CREATE) || inotify < 0) return -EINVAL
        const path = guest.path(at, length)
        if (path === undefined) return -EFAULT
        if (path.length === 0) return -ENOENT
        const dir = calls.base(seat.proc, AT_CWD, path)
        return files.waited(dir < 0 ? dir : files.withNames(() => kernel.update(() => watchPath(files, watches, inotify, dir, path, mask))))
      },
    },
    "runtime_fs.inotify_rm_watch": (fd: number, number: number) => {
      const inotify = inotifyOf(fd)
      return inotify < 0 ? inotify : kernel.update(() => watches.remove(inotify, number))
    },
  }
}
