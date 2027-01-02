/** Changes the mode and the dates of a file in the folder, and how long it is. */
import { EINVAL, EISDIR, ENOTSUP, EPERM, EROFS } from "../../abi/wire.ts"
import { fileNow } from "../../../store/clock.ts"
import { TIME_NOW } from "../../../store/time.ts"
import { type Computer, For, type Seen, Type, typeOf } from "./computer.ts"
import { mayUse } from "./names.ts"
import type { Found } from "./paths.ts"
import { May } from "./rights.ts"

/** Nanoseconds, or `TIME_NOW`. Undefined leaves a date as it is. */
export type NewTime = bigint | undefined
export type Meant = Pick<Found, "end" | "mounted" | "caller">

/** The bits that a program may give a file. None of them gives anybody the rights of the file's owner on the computer. */
const OF_FILE = 0o1777
/** What is made in a directory with this bit belongs to the group of the directory. */
const FOR_GROUP = 0o2000
const OF_DIRECTORY = OF_FILE | FOR_GROUP
/** A date that the computer has just noted is no further away than this. */
const RECENT_NS = 10_000_000_000n
const NS_PER_MS = 1_000_000n

/**
 * Why the caller can't change what only a file's owner may change, or 0. A directory that hides another file system is one of the
 * folder for programs, but nobody can change it: what they see of it is the top directory of the other file system.
 */
function refused({ end, mounted, caller }: Meant): number {
  if (mounted.as.readOnly || end.isShut) return -EROFS
  return mounted.rights.owns(end.seen, caller) ? 0 : -EPERM
}
export function changeMode(computer: Computer, meant: Meant, mode: number): number {
  const errno = refused(meant)
  if (errno !== 0) return errno
  const { file, seen } = meant.end
  const type = typeOf(seen)
  // As Linux has it. Otherwise this would be the mode of what the link stands for.
  if (type === Type.LINK) return -ENOTSUP
  return computer.setMode(file, mode & (type === Type.DIRECTORY ? OF_DIRECTORY : OF_FILE))
}
/**
 * Something new has the mode that the program wanted, when only the mask of this process's user has taken bits away. A directory can
 * also have rules of its own for what is made in it, a default ACL, and some file systems have no modes. There it stays as the computer
 * has made it, as on Linux.
 */
export function makeExact(computer: Computer, file: number, seen: Seen, mode: number): void {
  const now = Number(seen.mode)
  if ((now & OF_FILE) === mode) return
  const mask = computer.mask()
  if (mask < 0 || (now & OF_FILE) !== (mode & ~mask)) return
  computer.setMode(file, mode | (now & FOR_GROUP))
}

export function changeTimes(
  computer: Computer,
  meant: Meant,
  atime: NewTime,
  mtime: NewTime,
): number {
  if (atime === undefined && mtime === undefined) return 0
  let errno = refused(meant)
  // Whoever may write a file may say that it has changed now.
  if (errno === -EPERM && atime === TIME_NOW && mtime === TIME_NOW)
    errno = mayUse(computer, meant, May.WRITE)
  if (errno !== 0) return errno
  const { file, seen } = meant.end
  const isNow = atime === TIME_NOW || mtime === TIME_NOW
  const now = isNow ? nowFor(computer, file, seen) : 0n
  const pick = (time: NewTime, own: bigint): bigint => (time === TIME_NOW ? now : (time ?? own))
  return computer.setTimes(file, pick(atime, seen.atimeNs), pick(mtime, seen.mtimeNs))
}
/**
 * What the computer takes for the time when it dates files itself. That is up to some milliseconds behind the clock, and a file that is
 * dated by the clock would seem newer than one that is written after it. Any change of a file tells it.
 */
function nowFor(computer: Computer, file: number, { atimeNs, mtimeNs }: Seen): bigint {
  const clock = BigInt(fileNow()) * NS_PER_MS
  const errno = computer.setTimes(file, atimeNs, mtimeNs)
  const changed = errno === 0 ? computer.look(file) : errno
  if (typeof changed === "number") return clock
  const { ctimeNs } = changed
  const isOwn = ctimeNs > clock - RECENT_NS && ctimeNs < clock + RECENT_NS
  return isOwn ? ctimeNs : clock
}

/** Makes a file so long that somebody has not open. */
export function cutAt(computer: Computer, found: Found, size: number): number {
  const type = typeOf(found.end.seen)
  if (type === Type.DIRECTORY) return -EISDIR
  if (type !== Type.FILE) return -EINVAL
  if (found.mounted.as.readOnly) return -EROFS
  const errno = mayUse(computer, found, May.WRITE)
  if (errno !== 0) return errno
  const file = computer.openData(found.end.file, For.WRITING)
  if (file < 0) return file
  const result = computer.cut(file, size)
  computer.close(file)
  return result
}
