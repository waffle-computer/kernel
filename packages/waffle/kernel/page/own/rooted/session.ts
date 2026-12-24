/** All that the page has open below its folders. When the runtime ends, none of it stays open, and later calls say so. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import type { Files } from "../../../core.ts"
import { Saving } from "../files/saving.ts"
import { Steps } from "../files/steps.ts"

interface Closable {
  close(): Promise<void>
}

export class Session {
  readonly steps: Steps
  readonly saving: Saving
  private readonly open = new Set<Closable>()
  /** What is on its way to be closed. */
  private readonly closing = new Set<Promise<void>>()
  private isOver = false

  constructor(readonly files: Files) {
    this.steps = new Steps(files)
    // Every save is part of a call that was let in, so one that runs when the runtime ends can still save what it has done.
    this.saving = new Saving(files, {
      admit: (work) => work(),
      mustGoOn: () => this.steps.mustGoOn(),
    })
  }

  /** A call of the page. The end of the runtime waits for it. */
  async call<T>(work: () => Promise<T>): Promise<T> {
    if (this.isOver) throw new VfsErrnoError(Errno.EBADF, "Runtime is disposed")
    return this.steps.admit(work)
  }
  keep<T extends Closable>(what: T): T {
    this.open.add(what)
    return what
  }
  /** Nothing happens when it is closed already, as at the end. */
  async close(what: Closable): Promise<void> {
    if (!this.open.delete(what)) return
    const closing = what.close()
    this.closing.add(closing)
    try {
      await closing
    } finally {
      this.closing.delete(closing)
    }
  }
  /** Settled once the calls that run are over and everything is closed. */
  async end(): Promise<void> {
    this.isOver = true
    await this.steps.end()
    // The youngest first, because it may need one that was there before it.
    for (const what of Array.from(this.open).toReversed()) await this.close(what).catch(() => {})
    // Those that their owners close just now.
    await Promise.allSettled(this.closing)
  }
}
