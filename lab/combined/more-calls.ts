/** Calls that few programs make: bytes at a place, times and sizes by name, and the alarm clock. */
import { Access, EBADF, EINVAL, EISDIR, ESPIPE } from "../abi/wire.ts"
import { FileType, OpenFlag } from "../files/src/store.ts"
import type { CombinedCalls } from "./calls.ts"
import { F, FILE_ACCESS, FILE_PATH_ONLY, FileKind, isStored, P } from "./kernel/layout.ts"
import type { Task } from "./task.ts"

/** The row of an open file of the store that can be used with `access`, or a negative errno. */
function stored(calls: CombinedCalls, p: Task, fd: number, access: number): number {
  const { kernel } = calls
  const file = kernel.file(p.slot, fd)
  if (file < 0) return -EBADF
  const flags = kernel.fileWord(file, F.Flags)
  if (flags & FILE_PATH_ONLY || ((flags >> FILE_ACCESS) & access) !== access) return -EBADF
  return isStored(kernel.fileWord(file, F.Kind)) ? file : -ESPIPE
}
/** Read at `position` and leave the descriptor where it is. The whole Worker waits when the disk has to help. */
export function pread(calls: CombinedCalls, p: Task, fd: number, into: Uint8Array, position: number): number {
  const { kernel, files, image } = calls
  const file = stored(calls, p, fd, Access.READ)
  if (file < 0) return file
  const kind: FileKind = kernel.fileWord(file, F.Kind)
  if (kind === FileKind.Directory) return -EISDIR
  if (kind === FileKind.Device) return calls.read(p, fd, into)
  if (kind === FileKind.Computed) {
    calls.actFor(p.slot)
    return calls.proc.readAt(kernel.fileWord(file, F.Object), into, position)
  }
  if (kind === FileKind.Image) {
    const bytes = image.bytesOf(kernel.fileWord(file, F.Aux) - 1).subarray(position, position + into.length)
    into.set(bytes)
    return bytes.length
  }
  return files.read(kernel.fileWord(file, F.Object), into, position)
}
export function pwrite(calls: CombinedCalls, p: Task, fd: number, from: Uint8Array, position: number): number {
  const { kernel, files } = calls
  const file = stored(calls, p, fd, Access.WRITE)
  if (file < 0) return file
  const kind: FileKind = kernel.fileWord(file, F.Kind)
  if (kind === FileKind.Device || kind === FileKind.Computed) return calls.write(p, fd, from)
  return files.write(kernel.fileWord(file, F.Object), from, position)
}
/** `dup2`, and the old number is closed. */
export function renumber(calls: CombinedCalls, p: Task, from: number, to: number): number {
  if (calls.kernel.file(p.slot, from) < 0 || calls.kernel.file(p.slot, to) < 0) return -EBADF
  if (from === to) return 0
  const moved = calls.dup(p, from, to, true, calls.cloexec(p, from, 2) === 1)
  return moved < 0 ? moved : calls.close(p, from)
}
export function fchdir(calls: CombinedCalls, p: Task, fd: number): number {
  const dir = calls.base(p, fd, ".")
  return calls.files.waited(dir < 0 ? dir : calls.enter(p.slot, dir, "."))
}
/** Do `work` with a handle of the file that a name means. When that has to wait, all of it is done again. */
function through(calls: CombinedCalls, p: Task, dirfd: number, path: string, flags: number, work: (handle: number) => number): number {
  const { files } = calls
  const dir = calls.base(p, dirfd, path)
  const handle = dir < 0 ? dir : files.open(dir, path, flags, 0)
  if (handle < 0) return files.waited(handle)
  const result = work(handle)
  files.close(handle)
  return files.waited(result)
}
export function setPathTimes(calls: CombinedCalls, p: Task, dirfd: number, path: string, follow: boolean, atimeMs: number, mtimeMs: number): number {
  const flags = OpenFlag.PATH | (follow ? 0 : OpenFlag.NOFOLLOW)
  return through(calls, p, dirfd, path, flags, (handle) => calls.files.utimes(handle, atimeMs, mtimeMs))
}
export function truncatePath(calls: CombinedCalls, p: Task, dirfd: number, path: string, size: number): number {
  const { files, image } = calls
  return through(calls, p, dirfd, path, OpenFlag.WRITE, (handle) => {
    const ino = files.inoOf(handle)
    if (files.typeOf(ino) !== FileType.FILE) return -EINVAL
    const program = files.auxOf(ino)
    if (program < 0 && size > 0) return calls.askContents(ino)
    const errno = program > 0 ? files.materialize(handle, image.bytesOf(program - 1)) : 0
    return errno < 0 ? errno : files.truncate(handle, size)
  })
}
/** By the name that the file has now, so it cannot reach one that was deleted. */
export function chmodOpen(calls: CombinedCalls, p: Task, fd: number, mode: number): number {
  const { kernel, files } = calls
  const file = stored(calls, p, fd, 0)
  if (file < 0) return file
  const path = files.pathOf(files.inoOf(kernel.fileWord(file, F.Object)))
  return typeof path === "number" ? path : calls.chmod(p, 0, path, true, mode)
}
/** The signals that wait, in the guest's numbering of bits. */
export const pendingSignals = (calls: CombinedCalls, p: Task): number => (calls.kernel.proc(p.slot, P.Pending) & calls.kernel.proc(p.slot, P.Blocked)) >>> 1
