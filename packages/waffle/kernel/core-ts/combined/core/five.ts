import { AT_CWD, GONE } from "../../../abi/calls.ts"
import { resultOf } from "../../../abi/results.ts"
import type { Seat } from "../../../abi/placement.ts"
import { Access, accessOf, type Guest, Open } from "../../../abi/wire.ts"
import { isUnfinished } from "../../files/src/shared/shared-store.ts"
import type { CombinedCalls } from "../calls.ts"
import type { Task } from "../../../worker/task/task.ts"
import { isElsewhere } from "./fast.ts"
import { type FiveCalls, FOLLOW, STAT_BYTES, MASK_BYTES } from "../../../abi/file-calls.ts"
const FD_BYTES = 4


/** The calls for the process on this seat, with this memory. A few functions for each program, and none for a call. */
export function fiveCalls(calls: CombinedCalls, seat: Seat<Task>, guest: Guest): FiveCalls {
  const { fast } = calls
  /** Another thread may close the directory where a path starts, so the call holds it, see `Fast.base`. */
  const held = (dirfd: number): number => {
    if (!seat.proc.threaded) return 0
    if (dirfd === AT_CWD) return calls.keptCwd(seat.proc)
    return dirfd < 0 ? 0 : calls.fileOf(seat.proc, dirfd) + 1
  }
  const masksUpTo = (set: number, old: number): number => guest.upTo(Math.max(set >>> 0, old >>> 0) + MASK_BYTES)
  const over = (length: number, errno: number): number => {
    calls.followed(length)
    return errno
  }
  const open = (dirfd: number, dirflags: number, path: number, length: number, oflags: number, rights: number, fdflags: number, mode: number, out: number): number => {
    const limit = guest.upTo(Math.max((path >>> 0) + (length >>> 0), (out >>> 0) + FD_BYTES))
    if (guest.isShared) return over(length >>> 0, fast.openShared(seat.proc.slot, guest.view, limit, dirfd, held(dirfd), dirflags, path >>> 0, length >>> 0, oflags, rights, fdflags, mode, out >>> 0))
    return over(length >>> 0, fast.open(seat.proc.slot, guest.view, limit, dirfd, held(dirfd), dirflags, path >>> 0, length >>> 0, oflags, rights, fdflags, mode, out >>> 0))
  }
  // Apart from the quick ones, so that only a call that is made in the general way makes a string. The quick one has looked
  // whether the path is inside the memory, and a memory never becomes smaller.
  const openWaiting: typeof open = (dirfd, dirflags, path, length, oflags, rights, fdflags, mode, out) => {
    const access = accessOf(rights) | (oflags & Open.WRITE_INTENT ? Access.WRITE : 0)
    const fd = calls.open(seat.proc, dirfd, guest.path(path, length)!, (dirflags & FOLLOW) !== 0, oflags, access, fdflags, mode)
    if (fd < 0) return resultOf(fd)
    guest.view.setInt32(out >>> 0, fd, true)
    return 0
  }
  const statWaiting = (dirfd: number, flags: number, path: number, length: number, out: number): number =>
    resultOf(calls.statTo(seat.proc, dirfd, guest.path(path, length)!, (flags & FOLLOW) !== 0, guest.view, out))
  return {
    open(dirfd, dirflags, path, length, oflags, rights, fdflags, mode, out) {
      const errno = open(dirfd, dirflags, path, length, oflags, rights, fdflags, mode, out)
      return isElsewhere(errno) || isUnfinished(-errno) ? openWaiting(dirfd, dirflags, path, length, oflags, rights, fdflags, mode, out) : errno
    },
    dup: (fd, target, flags) => fast.dup(seat.proc.home, fd, target, flags),
    close: (fd) => fast.close(seat.proc.home, fd),
    stat(dirfd, flags, path, length, out, size) {
      const limit = guest.upTo(Math.max((path >>> 0) + (length >>> 0), (out >>> 0) + STAT_BYTES))
      const errno = over(length >>> 0, fast.stat(seat.proc.slot, guest.view, limit, guest.isShared, dirfd, held(dirfd), flags, path >>> 0, length >>> 0, out >>> 0, size))
      return isElsewhere(errno) ? statWaiting(dirfd, flags, path >>> 0, length >>> 0, out >>> 0) : errno
    },
    mask(how, set, old) {
      const limit = masksUpTo(set, old)
      const result = fast.mask(seat.proc.slot, guest.view, limit, how, set >>> 0, old >>> 0)
      return result === 0 && set !== 0 && calls.gone(seat.proc) ? GONE : result
    },
    quickMask(how, set, old) {
      const limit = masksUpTo(set, old)
      return fast.quickMask(seat.proc.slot, seat.proc.home, guest.view, limit, how, set >>> 0, old >>> 0)
    },
  }
}
