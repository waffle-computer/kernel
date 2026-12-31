/** What a listener says when a call fails. A service knows only the numbers of WASI, and files of the page have those of Linux. */
import * as Wasi from "../../../../../core/control/errno.ts"
import { RuntimeFileError } from "../../../../../core/control/runtime-file-error.ts"
import { Errno, type ErrnoCode, isVfsErrnoError } from "../../../../../vfs/errno.ts"
import { SocketError } from "../../../../sockets/outside.ts"
import { reportLater } from "../../callbacks.ts"
import { KernelError } from "../../../../tables/kernel-error.ts"

const FROM_LINUX: ReadonlyMap<ErrnoCode, number> = new Map([
  [Errno.EACCES, Wasi.EACCES],
  [Errno.EAGAIN, Wasi.EAGAIN],
  [Errno.EBADF, Wasi.EBADF],
  [Errno.EBUSY, Wasi.EBUSY],
  [Errno.ECANCELED, Wasi.ECANCELED],
  [Errno.EEXIST, Wasi.EEXIST],
  [Errno.EFBIG, Wasi.EFBIG],
  [Errno.EINVAL, Wasi.EINVAL],
  [Errno.EIO, Wasi.EIO],
  [Errno.EISDIR, Wasi.EISDIR],
  [Errno.ELOOP, Wasi.ELOOP],
  [Errno.EMFILE, Wasi.EMFILE],
  [Errno.ENAMETOOLONG, Wasi.ENAMETOOLONG],
  [Errno.ENFILE, Wasi.ENFILE],
  [Errno.ENOENT, Wasi.ENOENT],
  [Errno.ENOMEM, Wasi.ENOMEM],
  [Errno.ENOSPC, Wasi.ENOSPC],
  [Errno.ENOSYS, Wasi.ENOSYS],
  [Errno.ENOTDIR, Wasi.ENOTDIR],
  [Errno.ENOTSUP, Wasi.ENOTSUP],
  [Errno.EPERM, Wasi.EPERM],
  [Errno.EPIPE, Wasi.EPIPE],
  [Errno.ERANGE, Wasi.ERANGE],
  [Errno.EXDEV, Wasi.EXDEV],
])

/** Whoever has asked always gets a number. Whatever has none is a fault of ours, and is reported too. */
export function errnoOf(error: unknown): number {
  if (error instanceof SocketError || error instanceof KernelError) return error.errno
  if (isVfsErrnoError(error)) return FROM_LINUX.get(error.errno) ?? Wasi.EIO
  // The server of the page has failed, and the next call asks it again.
  if (!(error instanceof RuntimeFileError)) reportLater(error)
  return Wasi.EIO
}
export const canceled = (): KernelError => new KernelError(Wasi.ECANCELED, "the listener is closed")
