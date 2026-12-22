/**
 * The five calls whose implementation is being chosen, as programs import them, and what every version of them must
 * answer. Addresses are in the program's memory. Results are what the imports return: 0 or an errno for files, 0 or
 * more or a negative errno for the others.
 *
 * Which error comes first, where several are due:
 * 1. an address outside the program's memory: `EFAULT`;
 * 2. an empty path: `ENOENT`, or one above `LONGEST_PATH` bytes: `ENAMETOOLONG`;
 * 3. a relative path from a descriptor that is not open, `EBADF`, or not a file of the store, `ENOTDIR`;
 * 4. `open`: no free descriptor, `EMFILE`, then no free row or handle, `ENFILE`. Nothing was made yet;
 * 5. the path, name by name: not a directory, no permission to search it, a name above 255 bytes, no such name;
 * 6. `open`: a link, not a directory, a directory opened for writing, no permission.
 */
import { GONE, Stat } from "../../abi/calls.ts"
import { resultOf } from "../../abi/imports.ts"
import type { Seat } from "../../abi/placement.ts"
import { Access, accessOf, byteString, EFAULT, EINVAL, ENAMETOOLONG, ENOENT, type Guest, Open, writeNs, writeU64 } from "../../abi/wire.ts"
import type { CombinedCalls } from "../calls.ts"
import type { Task } from "../task.ts"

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
  quickMask?(how: number, set: number, old: number): number
}
/** Argument types, see `gate.ts`. Of the rights only the low half says something, and what a directory hands on nothing. */
export const SIGNATURES = { open: "iiiiinxiii", dup: "iii", close: "i", stat: "iiiiii", mask: "iii" } as const satisfies Record<Exclude<keyof FiveCalls, "quickMask">, string>

export const FOLLOW = 1
export const LONGEST_PATH = 4095
export const STAT_BYTES = 96
export const MASK_BYTES = 8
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
const LAST_CHANGE = 2

/** Who calls: the process on this seat, with this memory. */
export interface Caller {
  readonly seat: Seat<Task>
  readonly guest: Guest
}
/** One way to make the five calls. */
export interface Version {
  readonly name: string
  /** What has to be there before `start`. */
  readonly load?: () => Promise<void>
  /**
   * Once in each Worker, whose tables and general code `calls` has. The result makes the imports for one program after
   * another. Called again for the same Worker it starts anew, as in a Worker that takes over the number of a dead one.
   *
   * `step`, when it is there, must run around every store to the tables. It may throw, and then nothing more may be
   * done, not even an undo, as if the Worker had been ended.
   */
  start(calls: CombinedCalls, step?: () => void): (caller: Caller) => FiveCalls
}

/** The code of the kernel for all calls. Whatever a faster version leaves out, it leaves to this. */
export const general: Version = { name: "general", start: (calls) => (caller) => generalCalls(calls, caller) }

function generalCalls(calls: CombinedCalls, { seat, guest }: Caller): FiveCalls {
  const stat = new Stat()
  const path = (at: number, length: number): string => byteString(guest.bytes, at, length)
  const refuse = (at: number, length: number): number => {
    if (!guest.holds(at, length)) return EFAULT
    if (length === 0) return ENOENT
    return length > LONGEST_PATH ? ENAMETOOLONG : 0
  }
  return {
    open(dirfd, dirflags, at, length, oflags, rights, fdflags, mode, out) {
      at >>>= 0
      length >>>= 0
      out >>>= 0
      const refused = guest.holds(out, 4) ? refuse(at, length) : EFAULT
      if (refused) return refused
      const access = accessOf(rights) | (oflags & Open.WRITE_INTENT ? Access.WRITE : 0)
      const fd = calls.open(seat.proc, dirfd, path(at, length), (dirflags & FOLLOW) !== 0, oflags, access, fdflags, mode)
      if (fd < 0) return resultOf(fd)
      guest.view.setUint32(out, fd, true)
      return 0
    },
    dup: (fd, target, flags) => calls.dup(seat.proc, fd, target, (flags & DupFlag.EXACT) !== 0, (flags & DupFlag.CLOEXEC) !== 0),
    close: (fd) => 0 - calls.close(seat.proc, fd),
    stat(dirfd, flags, at, length, out, size) {
      if (size !== STAT_BYTES) return EINVAL
      at >>>= 0
      length >>>= 0
      out >>>= 0
      const refused = guest.holds(out, STAT_BYTES) ? refuse(at, length) : EFAULT
      if (refused) return refused
      const result = calls.stat(seat.proc, dirfd, path(at, length), (flags & FOLLOW) !== 0, stat)
      if (result < 0) return resultOf(result)
      writeStat(guest.view, out, stat)
      return 0
    },
    mask(how, set, old) {
      set >>>= 0
      old >>>= 0
      if ((set && !guest.holds(set, MASK_BYTES)) || (old && !guest.holds(old, MASK_BYTES))) return -EFAULT
      const change = how & ~NO_DISPATCH
      if (set && (change < 0 || change > LAST_CHANGE)) return -EINVAL
      // Both may be the same place.
      const wanted = set ? guest.view.getBigUint64(set, true) : 0n
      if (old) guest.view.setBigUint64(old, calls.signalMask(seat.proc), true)
      return set ? calls.setSignalMask(seat.proc, change, wanted) : 0
    },
  }
}

function writeStat(view: DataView, at: number, stat: Stat): void {
  writeU64(view, at, stat.dev)
  writeU64(view, at + 8, stat.ino)
  writeU64(view, at + 16, stat.type)
  writeU64(view, at + 24, stat.nlink)
  writeU64(view, at + 32, stat.size)
  writeNs(view, at + 40, stat.atimeMs)
  writeNs(view, at + 48, stat.mtimeMs)
  writeNs(view, at + 56, stat.ctimeMs)
  view.setUint32(at + 64, StatHas.MODE | StatHas.OWNER | StatHas.BLOCKS | (stat.fifo ? StatHas.FIFO : 0) | (stat.rdev ? StatHas.RDEV : 0), true)
  view.setUint32(at + 68, stat.mode, true)
  view.setUint32(at + 72, stat.uid, true)
  view.setUint32(at + 76, stat.gid, true)
  writeU64(view, at + 80, stat.blocks)
  writeU64(view, at + 88, stat.rdev)
}
export { GONE }
