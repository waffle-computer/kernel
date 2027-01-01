/**
 * What the page tells for an errno of the file store or the kernel. Those have the numbers of WASI and the page those of Linux, so one
 * must never stand for the other.
 */
import { Errno, type ErrnoCode } from "../../vfs/errno.ts"
import { Answer } from "./shared-numbers.ts"
import { OUTSIDE, Errno as StoreErrno } from "../tables/files.ts"
import { Errno as KernelErrno } from "../tables/layout.ts"

type Failure = readonly [ErrnoCode, string]
const IN_FOLDER: Failure = [
  Errno.ENOTSUP,
  "In a folder of the computer, which only programs can use",
]
const FAILURES: ReadonlyMap<number, Failure> = new Map<number, Failure>([
  [StoreErrno.ACCES, [Errno.EACCES, "Permission denied"]],
  [StoreErrno.AGAIN, [Errno.EAGAIN, "The file is not as expected"]],
  [StoreErrno.BADF, [Errno.EBADF, "Not an open file"]],
  [StoreErrno.BUSY, [Errno.EBUSY, "In use by the system"]],
  [StoreErrno.EXIST, [Errno.EEXIST, "File exists"]],
  [StoreErrno.FBIG, [Errno.EFBIG, "File too large"]],
  [StoreErrno.INVAL, [Errno.EINVAL, "Invalid argument"]],
  [StoreErrno.IO, [Errno.EIO, "The disk failed"]],
  [StoreErrno.ISDIR, [Errno.EISDIR, "Is a directory"]],
  [StoreErrno.LOOP, [Errno.ELOOP, "Too many symbolic links"]],
  [KernelErrno.MFILE, [Errno.EMFILE, "The page has too many open files"]],
  [StoreErrno.NAMETOOLONG, [Errno.ENAMETOOLONG, "File name too long"]],
  [StoreErrno.NFILE, [Errno.ENFILE, "Too many open files in the system"]],
  [StoreErrno.NOENT, [Errno.ENOENT, "No such file or directory"]],
  [StoreErrno.NOMEM, [Errno.ENOMEM, "Out of memory"]],
  [StoreErrno.NOSPC, [Errno.ENOSPC, "No space left"]],
  [StoreErrno.NOSYS, [Errno.ENOSYS, "Not supported here"]],
  [StoreErrno.NOTDIR, [Errno.ENOTDIR, "Not a directory"]],
  [StoreErrno.NOTEMPTY, [Errno.ENOTEMPTY, "Directory not empty"]],
  [StoreErrno.NOTSUP, [Errno.ENOTSUP, "Not supported"]],
  // A FIFO, a socket, or a device that isn't there. The page never waits for the other end of a FIFO.
  [StoreErrno.NXIO, [Errno.ENXIO, "Not a file with contents"]],
  [StoreErrno.PERM, [Errno.EPERM, "Operation not permitted"]],
  [StoreErrno.XDEV, [Errno.EXDEV, "On another file system"]],
  // No page can have such a folder, and in Node and Bun only programs get into it so far. The core has a number of its own for it,
  // which comes when the page asks what is at a path.
  [-OUTSIDE, IN_FOLDER],
  [-Answer.OUTSIDE, IN_FOLDER],
])

/** Its number and its words for the page. */
export function failureOf(errno: number): Failure {
  return FAILURES.get(errno) ?? [Errno.EIO, `Unknown error ${errno} of the store`]
}
