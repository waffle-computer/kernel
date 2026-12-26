/**
 * The five calls that programs make most, as programs import them, and what they must answer. Addresses are in the
 * program's memory. Results are what the imports return: 0 or an errno for files, 0 or more or a negative errno for the
 * others.
 *
 * Which error comes first, where several are due:
 * 1. an address outside the program's memory: `EFAULT`;
 * 2. an empty path: `ENOENT`, or one above `LONGEST_PATH` bytes: `ENAMETOOLONG`;
 * 3. a relative path from a descriptor that is not open, `EBADF`, or not a file of the store, `ENOTDIR`;
 * 4. `open`: no free descriptor, `EMFILE`, then no free row or handle, `ENFILE`. Nothing was made yet;
 * 5. the path, name by name: not a directory, no permission to search it, a name above 255 bytes, no such name;
 * 6. `open`: a link, not a directory, a directory opened for writing, no permission.
 */
import { AT_CWD, GONE } from "../../abi/calls.ts"
import { resultOf } from "../../abi/imports.ts"
import type { Seat } from "../../abi/placement.ts"
import { Access, accessOf, type Guest, Open } from "../../abi/wire.ts"
import { isUnfinished } from "../../files/src/shared/shared-store.ts"
import type { CombinedCalls } from "../calls.ts"
import type { Task } from "../task.ts"
import { isElsewhere } from "./fast.ts"

export interface FiveCalls {
  /** `runtime_fs.path_open_mode`. The descriptor goes to `out`. `open` and `stat` answer `BLOCK` when they have to be made again after a wait. */
  open(dirfd: number, dirflags: number, path: number, length: number, oflags: number, rights: number, fdflags: number, mode: number, out: number): number
  /** `runtime_proc.fd_dup`. */
  dup(fd: number, target: number, flags: number): number
  /** `fd_close`. */
  close(fd: number): number
  /** `runtime_fs.path_filestat_ext`. */
  stat(dirfd: number, flags: number, path: number, length: number, out: number, size: number): number
  /** `runtime_proc.signal_mask`. `set` and `old` are addresses of 64-bit masks, or 0. It may answer `GONE`. */
  mask(how: number, set: number, old: number): number
  /** `mask` where that is all there is to it: no handler is due and the process lives on. Otherwise it does nothing and answers `SLOW`. */
  quickMask(how: number, set: number, old: number): number
}
/** Argument types, see `gate.ts`. Of the rights only the low half says something, and what a directory hands on nothing. */
export const SIGNATURES = { open: "iiiiinxiii", dup: "iii", close: "i", stat: "iiiiii", mask: "iii" } as const satisfies Record<Exclude<keyof FiveCalls, "quickMask">, string>

export const FOLLOW = 1
export const STAT_BYTES = 96
export const MASK_BYTES = 8
const FD_BYTES = 4
/** `signal_mask` was called by libc itself, which does not want handlers to run in it. */
export const NO_DISPATCH = 0x100
export enum DupFlag {
  CLOEXEC = 1,
  /** `target` itself, as `dup2`. Otherwise the first free one from there on. */
  EXACT = 2,
}
/** Bits of the word that says which fields of the longer record hold something. */
export enum StatHas {
  MODE = 1,
  OWNER = 2,
  BLOCKS = 4,
  FIFO = 8,
  RDEV = 16,
}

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
