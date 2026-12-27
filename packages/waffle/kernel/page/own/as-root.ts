/** What the page does in the files for the system itself. */
import {
  type Files,
  newStat,
  type PageFilesInRust,
  type Refused,
  ROOT_INO,
  type StoreStat as Stat,
  StoreErrno as Errno,
} from "../../core.ts"
import { KernelError } from "./kernel-error.ts"

/** Those of a page can have the core in Rust. */
type SomeFiles = Files & { readonly inRust?: PageFilesInRust | undefined }

export class AsRoot<Those extends SomeFiles = SomeFiles> {
  constructor(readonly files: Those) {}

  /** `step` is done again until it need not wait, so it must do nothing before that. Its errno is thrown, with `what` in the text. */
  async act(what: string, step: () => number): Promise<number> {
    const { files } = this
    const result = await files.patient(() => {
      files.actFor(0, 0)
      return step()
    })
    if (result < 0) throw new KernelError(-result, what)
    return result
  }
  /** Throws the same when the core in Rust can't make something. */
  async made(making: Promise<Refused | undefined>): Promise<void> {
    const refused = await making
    if (refused) throw new KernelError(-refused.errno, refused.path)
  }
  /** What is at this name, which may be a link, or nothing when nothing is. */
  async statOf(path: string): Promise<Stat | undefined> {
    const { files } = this
    const stat = newStat()
    let isThere = true
    await this.act(path, () => {
      const errno = files.stat(ROOT_INO, path, false, stat)
      isThere = errno !== -Errno.NOENT
      return isThere ? errno : 0
    })
    return isThere ? stat : undefined
  }
  /** `work` with an open file or directory, which is closed afterwards whatever happens. */
  async using<T>(
    what: string,
    open: () => number,
    work: (handle: number) => Promise<T>,
  ): Promise<T> {
    const handle = await this.act(what, open)
    try {
      return await work(handle)
    } finally {
      await this.act(what, () => this.files.close(handle))
    }
  }
}
