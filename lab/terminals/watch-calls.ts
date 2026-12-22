/** The system calls of `inotify`, as Linux has them, with one bit more: `IN_RECURSIVE` watches a whole tree. */
import type { Seat } from "../abi/placement.ts"
import { byteString, EBADF, EFAULT, EINVAL, ENOENT, FT_UNKNOWN, type Guest } from "../abi/wire.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import type { Files } from "../combined/files.ts"
import type { Kernel } from "../combined/kernel/kernel.ts"
import { F } from "../combined/kernel/layout.ts"
import type { AddedImport } from "../combined/modules.ts"
import type { Task } from "../combined/task.ts"
import { InodeField as I } from "../files/src/shared/layout.ts"
import { Errno, FileType } from "../files/src/store.ts"
import { Kind } from "./kernel/kinds.ts"
import { ALL_CHANGES, Bit, FileWatches } from "./kernel/watches.ts"

enum Flag {
  CLOEXEC = 1,
  NONBLOCK = 2,
}
const AT_CWD = -2
const MAY_READ = 4

/** Members of the store that are private to it. */
interface Inside {
  walk(dir: number, path: string, from: number, end: number, follow: boolean, depth: number): number
  may(ino: number, want: number): boolean
}

/** Whoever changes files through `files` tells those who watch, from here on. */
export function watchesOn(kernel: Kernel, files: Files): FileWatches {
  const watches = new FileWatches(kernel, files)
  files.witness = watches
  return watches
}
/** Watch what `path` leads to, for the user that `files` acts for. The lock is held. The number of the watch, or -errno. */
export function watchPath(files: Files, watches: FileWatches, inotify: number, dir: number, path: string, mask: number): number {
  const inside = files as unknown as Inside
  const ino = inside.walk(dir, path, 0, path.length, (mask & Bit.DONT_FOLLOW) === 0, 0)
  if (ino < 0) return ino
  if (mask & Bit.ONLYDIR && files.w[files.at.inode + ino * I.WORDS + I.MODE]! >>> 16 !== FileType.DIR) return -Errno.NOTDIR
  return inside.may(ino, MAY_READ) ? watches.add(inotify, ino, mask) : -Errno.ACCES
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
    const file = kernel.file(seat.proc.home, fd)
    if (file < 0) return -EBADF
    return kernel.fileWord(file, F.Kind) === (Kind.INOTIFY as number) ? kernel.fileWord(file, F.Object) : -EINVAL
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
        if (!guest.holds(at >>> 0, length >>> 0)) return -EFAULT
        const path = byteString(guest.bytes, at >>> 0, length >>> 0)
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
