/**
 * With the core in Rust, the process itself opens every file that somebody opens below a folder, so each has a descriptor for its
 * locks. What the page only reads for a moment is open in its other process. A process loses its locks on ranges of a file with
 * any descriptor of it that it closes, and those are not the ones that its caller means.
 */
import { Errno } from "../../../../vfs/errno.ts"
import type { PageFilesInRust } from "../../../core.ts"
import { canceled } from "../last-calls.ts"
import {
  bad,
  Holder,
  type May,
  NO_PROCESS,
  type Tables,
  type Wanted,
  type Watching,
} from "./holder.ts"
import type { OpenedFile } from "./opened.ts"

/**
 * Makes a change that takes the lock of the tables by itself, as soon as nobody else has that. Nothing when the runtime ends and that
 * was too long.
 */
function whenFree<T>(
  { files, kernel }: Tables,
  change: () => T,
): Promise<{ readonly answer: T } | undefined> {
  const isTooLate = files.lastCalls.waiting(files.w)
  return kernel.whenFree(
    () => ({ answer: change() }),
    undefined,
    () => isTooLate(false),
  )
}
async function answerOf<T>(tables: Tables, change: () => T): Promise<T> {
  const done = await whenFree(tables, change)
  if (!done) throw canceled()
  return done.answer
}

export class HolderInRust extends Holder {
  private constructor(
    tables: Tables,
    private readonly inRust: PageFilesInRust,
    slot: number,
    notices: Watching,
  ) {
    super(tables, slot, notices)
  }
  static async start(tables: Tables, inRust: PageFilesInRust, notices: Watching): Promise<Holder> {
    const slot = await answerOf(tables, () => inRust.newProcess())
    if (slot < 0) throw bad(Errno.EAGAIN, NO_PROCESS)
    return new HolderInRust(tables, inRust, slot, notices)
  }
  protected end(): Promise<unknown> {
    const { slot, tables } = this
    return whenFree(tables, () => tables.kernel.end(slot, 0))
  }

  async descriptorOf({ handle }: OpenedFile): Promise<number> {
    const { inRust, slot } = this
    const own = inRust.descriptorOf(handle)
    if (own?.slot !== slot) throw new Error("another process has the file open")
    return own.fd
  }
  async dropRanges(inode: number): Promise<void> {
    const { inRust, slot, tables } = this
    await answerOf(tables, () => inRust.locks.unlockRanges(slot, inode))
  }
  protected tryToChange(fd: number, { mayWait, ...request }: Wanted, may: May): Promise<number> {
    const { inRust, slot, tables } = this
    return answerOf(tables, () => {
      may.lock()
      return inRust.locks.change(slot, fd, request, mayWait)
    })
  }
  async giveUp(): Promise<void> {
    const { inRust, slot, tables } = this
    await whenFree(tables, () => inRust.locks.giveUp(slot))
  }
}
