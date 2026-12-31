/**
 * Directories that a caller holds open by a number. Each stays the one that it was, whatever its name becomes, until it is
 * released or the runtime ends.
 */
import { inTypeScript } from "./files-in-typescript.ts"
import { Errno, VfsErrnoError } from "../../../vfs/errno.ts"
import { OpenFlag, ROOT_INO } from "../../tables/files.ts"
import type { PageFiles } from "../page-files.ts"
import { toStore } from "./files/paths.ts"
import { ROOT } from "./files/rights.ts"
import { Session } from "./rooted/session.ts"

interface Held {
  /** Its handle in the store. Once that is closed, another file can get the same one. */
  readonly handle: number
  close(): Promise<void>
}

export class Directories {
  private readonly session: Session
  private readonly held = new Map<number, Held>()
  /** No number is given out twice, so an old one never means another directory. */
  private last = 0

  constructor(private readonly files: PageFiles) {
    this.session = new Session(files)
  }

  /** Links are followed. Answers the number. */
  hold(path: string): Promise<number> {
    const { files, session } = this
    return session.call(async () => {
      const { steps } = session
      const name = toStore(path)
      const flags = OpenFlag.DIRECTORY | OpenFlag.PATH
      const handle = await steps.step(
        name,
        () => inTypeScript(files).open(ROOT_INO, name, flags, 0),
        ROOT,
        (rust, acts) => rust.open(name, OpenFlag.DIRECTORY | OpenFlag.READ, 0, { acts }),
      )
      const close = async (): Promise<void> => {
        await steps.step(name, () => files.close(handle))
      }
      const number = ++this.last
      this.held.set(number, session.keep({ handle, close }))
      return number
    })
  }
  /**
   * The row that the store has it in. Whoever needs that asks in the same step that uses it: after a release, the row can
   * be another file's. A directory that was removed still has one, but takes no new names.
   */
  rowOf(number: number): number {
    const held = this.held.get(number)
    if (!held) throw new VfsErrnoError(Errno.EBADF, "Not a directory that is held open")
    return this.files.inoOf(held.handle)
  }
  /** Nothing happens when it was released already. */
  async release(number: number): Promise<void> {
    const held = this.held.get(number)
    this.held.delete(number)
    if (held) await this.session.close(held)
  }
  /** Settled once all are closed. */
  async end(): Promise<void> {
    await this.session.end()
    this.held.clear()
  }
}

// Its files are there already when this one is loaded, see `machine.ts`.
export { startMachine } from "./machine.ts"
