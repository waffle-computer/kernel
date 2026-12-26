/** Calls that few programs make: bytes at a place, times and sizes by name, and the alarm clock. */
import { Access, EBADF, EINVAL, EISDIR, ESPIPE, SAVING_FLAGS } from "../abi/wire.ts"
import { FileType, OpenFlag } from "../files/src/store.ts"
import type { CombinedCalls } from "./calls.ts"
import { F, FILE_ACCESS, FILE_PATH_ONLY, FileKind, isStored, P } from "./kernel/layout.ts"
import type { Task } from "./task.ts"

/** The row of an open file that can be used with `access`, or `EBADF`. */
function openFor(calls: CombinedCalls, p: Task, fd: number, access: number): number {
  const file = calls.fileOf(p, fd)
  if (file < 0) return -EBADF
  const flags = calls.kernel.fileWord(file, F.Flags)
  return flags & FILE_PATH_ONLY || ((flags >> FILE_ACCESS) & access) !== access ? -EBADF : file
}
/** The same for a file of the store. All others answer `ESPIPE`. */
function stored(calls: CombinedCalls, p: Task, fd: number, access: number): number {
  const file = openFor(calls, p, fd, access)
  return file < 0 || isStored(calls.kernel.fileWord(file, F.Kind)) ? file : -ESPIPE
}
/** Read at `position` and leave the descriptor where it is. */
export function pread(calls: CombinedCalls, p: Task, fd: number, into: Uint8Array, position: number): number {
  const file = openFor(calls, p, fd, Access.READ)
  if (file < 0) return file
  const kind = calls.kernel.fileWord(file, F.Kind)
  if (!isStored(kind)) return calls.added[kind]?.readAt?.(p, file, into, position) ?? -ESPIPE
  return readAt(calls, p, fd, file, into, position)
}
function readAt(calls: CombinedCalls, p: Task, fd: number, file: number, into: Uint8Array, position: number): number {
  const { kernel, files, image } = calls
  const kind: FileKind = kernel.fileWord(file, F.Kind)
  if (kind === FileKind.Directory) return -EISDIR
  if (kind === FileKind.Device) return calls.read(p, fd, into)
  if (kind === FileKind.Computed) {
    calls.actFor(p.home)
    return calls.proc.readAt(kernel.fileWord(file, F.Target), into, position)
  }
  calls.moves(into.length)
  if (kind === FileKind.Image) {
    const bytes = image.bytesOf(kernel.fileWord(file, F.Aux) - 1).subarray(position, position + into.length)
    into.set(bytes)
    return bytes.length
  }
  files.waiter = p.slot
  const object = kernel.fileWord(file, F.Target)
  return files.waited(p.isWatched ? files.readAtWatched(object, into, position) : files.readAt(object, into, position))
}
export function pwrite(calls: CombinedCalls, p: Task, fd: number, from: Uint8Array, position: number): number {
  const file = stored(calls, p, fd, Access.WRITE)
  return file < 0 ? file : writeAt(calls, p, fd, file, from, position)
}
function writeAt(calls: CombinedCalls, p: Task, fd: number, file: number, from: Uint8Array, position: number): number {
  const { kernel, files } = calls
  const kind: FileKind = kernel.fileWord(file, F.Kind)
  if (kind === FileKind.Device || kind === FileKind.Computed) return calls.write(p, fd, from)
  calls.moves(from.length)
  files.waiter = p.slot
  p.saves = (kernel.fileWord(file, F.Flags) & SAVING_FLAGS) !== 0
  return files.waited(files.writeNext(kernel.fileWord(file, F.Target), from, position))
}
/** `dup2`, and the old number is closed. */
export function renumber(calls: CombinedCalls, p: Task, from: number, to: number): number {
  if (calls.kernel.file(p.home, from) < 0 || calls.kernel.file(p.home, to) < 0) return -EBADF
  if (from === to) return 0
  const moved = calls.dup(p, from, to, true, calls.cloexec(p, from, 2) === 1)
  return moved < 0 ? moved : calls.close(p, from)
}
export function fchdir(calls: CombinedCalls, p: Task, fd: number): number {
  const dir = calls.base(p, fd, ".")
  return calls.files.waited(dir < 0 ? dir : calls.enter(p.home, dir, "."))
}
/** Do `work` with a handle of the file that a name means. When that has to wait, all of it is done again. */
function through(calls: CombinedCalls, p: Task, dirfd: number, path: string, flags: number, work: (handle: number) => number): number {
  const { files } = calls
  const dir = calls.base(p, dirfd, path)
  const handle = dir < 0 ? dir : files.open(dir, path, flags | OpenFlag.QUIET, 0)
  if (handle < 0) return files.waited(handle)
  const result = work(handle)
  files.close(handle)
  return files.waited(result)
}
export function setPathTimes(calls: CombinedCalls, p: Task, dirfd: number, path: string, follow: boolean, atime: bigint | undefined, mtime: bigint | undefined): number {
  const flags = OpenFlag.PATH | (follow ? 0 : OpenFlag.NOFOLLOW)
  return through(calls, p, dirfd, path, flags, (handle) => calls.files.utimes(handle, atime, mtime))
}
export function truncatePath(calls: CombinedCalls, p: Task, dirfd: number, path: string, size: number): number {
  const { files } = calls
  return through(calls, p, dirfd, path, OpenFlag.WRITE, (handle) => {
    const ino = files.inoOf(handle)
    if (files.typeOf(ino) !== FileType.FILE) return -EINVAL
    // Nobody needs the bytes of a file that will be empty.
    const errno = files.isElsewhere(ino) && size > 0 ? calls.bringContents(ino) : 0
    return errno < 0 ? errno : files.truncate(handle, size)
  })
}
/** Also when the file has no name any more. */
export function chmodOpen(calls: CombinedCalls, p: Task, fd: number, mode: number): number {
  const file = stored(calls, p, fd, 0)
  calls.actFor(p.home)
  return file < 0 ? file : calls.files.chmodOpen(calls.kernel.fileWord(file, F.Target), mode & 0o7777)
}
/** The signals that wait for this thread or for any of its process, in the guest's numbering of bits. */
export function pendingSignals({ kernel }: CombinedCalls, p: Task): number {
  const waiting = kernel.proc(p.slot, P.Pending) | kernel.proc(p.home, P.Shared)
  return (waiting & kernel.proc(p.slot, P.Blocked)) >>> 1
}
