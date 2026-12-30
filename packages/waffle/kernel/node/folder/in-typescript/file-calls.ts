/** Stands in front of the calls on open files that the core in TypeScript makes, and makes those on files of the folder. */
import { Access, EBADF, FT_UNKNOWN } from "../../../abi/wire.ts"
import type { SeldomCalls } from "../../../calls/seldom.ts"
import type { CombinedCalls, Kernel, KernelFileType } from "../../../core.ts"
import { FILE_ACCESS, FILE_FLAGS, P } from "../../../tables/layout.ts"
import { Kind } from "../../../tables/kinds.ts"
import { Ready } from "../../../tables/process.ts"
import type { Task } from "../../../worker/task/task.ts"
import type { Held, Where } from "../core.ts"
import { type HeldFiles, UNREACHABLE } from "../files.ts"
import type { OpenFiles } from "../open-files.ts"
import type { CoreInTypeScript } from "./core.ts"
import { handleOf, isUntold, lockOf, ticketIn } from "./rows.ts"

/** What the kernel has to know of such files, in every thread and for the page. */
export const kindFor = (kernel: Kernel, open: OpenFiles): KernelFileType => ({
  // As for all files with contents: nobody ever waits for them.
  readiness: (_, want) =>
    (want & Access.READ ? Ready.In : 0) | (want & Access.WRITE ? Ready.Out : 0),
  watch: () => {},
  closed: (file) => open.closeLater(ticketIn(kernel, file)),
  handleOf: (file) => handleOf(kernel, file),
  inodeOf: (file) => lockOf(kernel, file),
  isUntold: (file) => isUntold(kernel, file),
})

export function addFileCalls(
  calls: CombinedCalls,
  core: CoreInTypeScript,
  held: HeldFiles,
  open: OpenFiles,
): void {
  addKind(calls, core, held)
  addClose(calls, core, open)
  addLooks(calls, core, held)
  addChanges(calls, core, held)
  addDirectories(calls, core, held)
}

function addKind(calls: CombinedCalls, core: CoreInTypeScript, held: HeldFiles): void {
  const on = (file: number, work: (at: Held) => number): number => {
    const at = core.heldAt(file)
    return at ? work(at) : -EBADF
  }
  calls.added[Kind.FOLDER] = {
    type: FT_UNKNOWN,
    // So a short line in several pieces is not torn apart by what another process writes to the end.
    isWhole: true,
    read: (_, file, into) => on(file, (at) => held.read(at, into)),
    write: (_, file, from) => on(file, (at) => held.write(at, from)),
    readAt(_, file, into, position) {
      calls.moves(into.length)
      return on(file, (at) => held.readAt(at, into, position))
    },
    writeAt(_, file, from, position) {
      calls.moves(from.length)
      return on(file, (at) => held.writeAt(at, from, position))
    },
    name(file) {
      const at = core.heldIn(file)
      return at ? held.shownName(at.ticket, { slot: 0, directory: at.directory }) : UNREACHABLE
    },
  }
}
/**
 * A program that closes a file hears when the computer has lost something of it. `dup2`, `exec` and the end of a program say nothing.
 * Stored files are closed without coming here.
 */
function addClose({ kernel }: CombinedCalls, core: CoreInTypeScript, open: OpenFiles): void {
  const close = kernel.close.bind(kernel)
  kernel.close = (slot, fd) => {
    const isInFolder = core.heldAt(kernel.file(slot, fd)) !== undefined
    return isInFolder ? open.closing(() => close(slot, fd)) : close(slot, fd)
  }
}
/** A file of the folder, and who makes a call on it. */
type On = (at: Held, where: Where) => number
/** Makes the call with `own`, unless it is on a file of the folder. */
const onFd =
  (calls: CombinedCalls, core: CoreInTypeScript) =>
  (p: Task, fd: number, own: () => number, inside: On): number => {
    const file = calls.fileOf(p, fd)
    const at = core.heldAt(file)
    return at ? inside(at, core.whereIn(p.home, core.directoryOf(file))) : own()
  }

function addLooks(calls: CombinedCalls, core: CoreInTypeScript, held: HeldFiles): void {
  const { kernel } = calls
  const statRow = calls.statRow.bind(calls)
  calls.statRow = (file, out) => {
    const at = core.heldAt(file)
    // Nothing that is said of a file depends on who asks.
    return at ? held.stat(at, core.whereIn(0, core.directoryOf(file)), out) : statRow(file, out)
  }
  const roomOfRow = calls.roomOfRow.bind(calls)
  calls.roomOfRow = (file, out) => {
    const at = core.heldAt(file)
    return at ? held.room(at, out) : roomOfRow(file, out)
  }
  const fdstat = calls.fdstat.bind(calls)
  calls.fdstat = (p, fd, out) => {
    const at = core.heldAt(calls.fileOf(p, fd))
    if (!at) return fdstat(p, fd, out)
    out.type = at.type
    out.hasPosition = true
    out.flags = at.flags & FILE_FLAGS
    out.access = (at.flags >> FILE_ACCESS) & (Access.READ | Access.WRITE)
    return 0
  }
  const getcwd = calls.getcwd.bind(calls)
  calls.getcwd = (p) => {
    for (;;) {
      const file = kernel.proc(p.home, P.Cwd) - 1
      const at = core.heldIn(file)
      if (!at) return getcwd(p)
      const { ticket, directory } = at
      const path = held.workingIn(ticket, { slot: p.home, directory })
      // Another thread may have left the directory meanwhile, and then the row can be somebody else's file.
      if (kernel.proc(p.home, P.Cwd) - 1 === file && core.ticketOf(file) === ticket) return path
    }
  }
}

function addChanges(calls: CombinedCalls, core: CoreInTypeScript, held: HeldFiles): void {
  const on = onFd(calls, core)
  const truncate = calls.truncate.bind(calls)
  calls.truncate = (p, fd, size) =>
    on(
      p,
      fd,
      () => truncate(p, fd, size),
      (at) => held.truncate(at, size),
    )
  const setFlags = calls.setFlags.bind(calls)
  calls.setFlags = (p, fd, flags) => {
    const own = (): number => setFlags(p, fd, flags)
    return on(p, fd, own, (at) => held.prepareFlags(at, flags) || own())
  }
  const fsync = calls.fsync.bind(calls)
  calls.fsync = (p, fd) =>
    on(
      p,
      fd,
      () => fsync(p, fd),
      (at) => held.save(at),
    )
  const setTimes = calls.setTimes.bind(calls)
  calls.setTimes = (p, fd, atime, mtime) => {
    const own = (): number => setTimes(p, fd, atime, mtime)
    return on(p, fd, own, (at, where) => held.setTimes(at, where, atime, mtime))
  }
}
/** The one that hardly any program makes. */
export const seldomOnFiles = (
  calls: CombinedCalls,
  core: CoreInTypeScript,
  held: HeldFiles,
  own: SeldomCalls,
): Pick<SeldomCalls, "chmodOpen"> => ({
  chmodOpen: (_, p, fd, mode) => {
    const inKernel = (): number => own.chmodOpen(calls, p, fd, mode)
    return onFd(calls, core)(p, fd, inKernel, (at, where) => held.chmod(at, where, mode))
  },
})

function addDirectories(calls: CombinedCalls, core: CoreInTypeScript, held: HeldFiles): void {
  const on = onFd(calls, core)
  const seek = calls.seek.bind(calls)
  calls.seek = (p, fd, offset, whence) =>
    on(
      p,
      fd,
      () => seek(p, fd, offset, whence),
      (at) => held.seek(at, offset, whence),
    )
  const list = calls.list.bind(calls)
  calls.list = (p, fd, cookie, sink) =>
    on(
      p,
      fd,
      () => list(p, fd, cookie, sink),
      (at) => held.list(at, cookie, sink),
    )
}
