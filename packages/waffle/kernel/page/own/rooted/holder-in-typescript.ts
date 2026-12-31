/** With the core in TypeScript, a file goes to the process with its first lock, and closing the descriptor drops its locks. */
import { Errno } from "../../../../vfs/errno.ts"
import {
  Access,
  Errno as KernelErrno,
  FILE_ACCESS,
  FileKind,
  NONE,
} from "../../../tables/layout.ts"
import { OpenFlag } from "../../../tables/files.ts"
import type { UnderLock } from "../../../tables/lock.ts"
import type { Kernel } from "../../../core.ts"
import { addedTo } from "../../../core-install.ts"
import { canceled } from "../last-calls.ts"
import {
  bad,
  failure,
  Holder,
  type May,
  NO_PROCESS,
  type Tables,
  type Wanted,
  type Watching,
} from "./holder.ts"
import type { OpenedFile } from "./opened.ts"

/**
 * Makes one change of the kernel's tables as soon as nobody else has their lock. A Worker may keep that for good, so a runtime
 * that ends waits for it no longer than for its files. Nothing when that was too long.
 */
function whenTaken<T>(
  { kernel, files }: Tables<Kernel>,
  work: UnderLock<T>,
): Promise<{ readonly answer: T } | undefined> {
  const isTooLate = files.lastCalls.waiting(files.w)
  return kernel.whenTaken(
    () => ({ answer: work() }),
    undefined,
    () => isTooLate(false),
  )
}
/** The same for a caller who needs the answer. */
async function changeTables<T>(tables: Tables<Kernel>, work: UnderLock<T>): Promise<T> {
  const done = await whenTaken(tables, work)
  if (!done) throw canceled()
  return done.answer
}

export class HolderInTypeScript extends Holder<Kernel> {
  /** The files that it has. */
  private readonly descriptors = new WeakMap<OpenedFile, Promise<number>>()

  static async start(tables: Tables<Kernel>, notices: Watching): Promise<Holder> {
    const { kernel } = tables
    const slot = await changeTables(tables, () => kernel.createHost(kernel.worker))
    if (slot < 0) throw bad(Errno.ENOLCK, NO_PROCESS)
    return new HolderInTypeScript(tables, slot, notices)
  }
  protected end(): Promise<unknown> {
    const { slot, tables } = this
    return whenTaken(tables, () => tables.kernel.end(slot, 0))
  }

  descriptorOf(file: OpenedFile): Promise<number> {
    const known = this.descriptors.get(file)
    if (known) return known
    const taken = this.take(file.handle, file.flags)
    this.descriptors.set(file, taken)
    taken.then(
      (fd) => file.closeWith(() => this.close(fd)),
      () => this.descriptors.delete(file),
    )
    return taken
  }
  /** The descriptor that has this handle of the store from now on. */
  private take(handle: number, flags: number): Promise<number> {
    const { slot, tables } = this
    const { kernel } = tables
    const reads = flags & OpenFlag.READ ? Access.Read : 0
    const writes = flags & OpenFlag.WRITE ? Access.Write : 0
    return changeTables(tables, () => {
      // What kind of file it is matters only to programs, and none has it.
      const file = kernel.newFile(FileKind.Regular, handle, (reads | writes) << FILE_ACCESS, slot)
      const fd = file === NONE ? -KernelErrno.NFILE : kernel.bind(slot, 0, file, 0)
      // After an error, nothing of this has happened.
      if (fd < 0) throw failure(-fd)
      return fd
    })
  }
  private async close(fd: number): Promise<void> {
    const { slot, tables } = this
    await changeTables(tables, () => tables.kernel.close(slot, fd))
  }
  async dropRanges(inode: number): Promise<void> {
    const { slot, tables } = this
    const { kernel } = tables
    const { locks } = addedTo(kernel)
    await changeTables(tables, () => kernel.update(() => locks.descriptorClosed(slot, NONE, inode)))
  }

  protected tryToChange(fd: number, { mayWait, ...request }: Wanted, may: May): Promise<number> {
    const { slot, tables } = this
    const { kernel } = tables
    return changeTables(tables, () => {
      may.lock()
      return addedTo(kernel).locks.change(slot, kernel.file(slot, fd), request, mayWait)
    })
  }
  async giveUp(): Promise<void> {
    const { slot, tables } = this
    const { locks } = addedTo(tables.kernel)
    await whenTaken(tables, () => locks.giveUp(slot))
  }
}
