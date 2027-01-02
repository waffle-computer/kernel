/** Why a service can't have what it has asked for, when that is not the kernel's answer. */
import { Errno, type ErrnoCode, VfsErrnoError } from "../../../../../vfs/errno.ts"

export const wrong = (errno: ErrnoCode, why: string): VfsErrnoError => new VfsErrnoError(errno, why)
export const canceled = (why: string): VfsErrnoError => wrong(Errno.ECANCELED, why)
