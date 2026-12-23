/** Where the page finds the contents of files that come later. Each group that has such files names their sources here. */
import { FileType, type Files, newStat, NONE, ROOT_INO, StoreErrno as Errno } from "../../core.ts"
import { CannotBring, type Supplier } from "../../late/pending.ts"
import { hexOf } from "../../late/source.ts"
import type { SystemImage } from "../../late/system-image.ts"
import { KernelError } from "./process.ts"

/** Gives the contents that a source stands for. `signal` says that nobody waits for them any more. */
export type Bring = (source: Int32Array, signal: AbortSignal) => Promise<Uint8Array>
/** What `bring` needs of a machine. */
export interface Fetching {
  readonly files: Files
  readonly image: SystemImage
  /** Puts the contents into a file that waits for them. 0, also when it had them already, or -errno. */
  readonly bring: (ino: number, source: Int32Array, signal: AbortSignal) => Promise<number>
}
const NEVER = new AbortController().signal

export class Supplies implements Supplier {
  /** Two files can have the same contents, from different places. */
  private readonly known = new Map<string, Set<Bring>>()

  /** Answers how to take it back. */
  add(source: Int32Array, bring: Bring): () => void {
    const key = hexOf(source)
    const all = this.known.get(key) ?? new Set()
    this.known.set(key, all.add(bring))
    return () => {
      all.delete(bring)
      if (all.size === 0 && this.known.get(key) === all) this.known.delete(key)
    }
  }
  readonly contents = async (source: Int32Array, signal: AbortSignal): Promise<Uint8Array> => {
    const [bring] = this.known.get(hexOf(source)) ?? []
    if (!bring) throw new CannotBring(Errno.IO)
    return bring(source, signal)
  }

  /** Brings the contents of the file at `path` if they are still to come. A program does the same by itself, but the page has to ask. */
  async bring({ files, image, bring }: Fetching, path: string, signal = NEVER): Promise<void> {
    const stat = newStat()
    for (;;) {
      const errno = await files.patient(() => {
        files.actFor(0, 0)
        return files.stat(ROOT_INO, path, true, stat)
      })
      if (errno < 0) throw new KernelError(-errno, path)
      // Those of the system image never come into the store.
      if (stat.type !== FileType.FILE || stat.aux === 0) return
      if (image.find(stat.source) !== NONE) return
      const failed = await bring(stat.row, stat.source.slice(), signal).catch(errnoOf)
      if (failed < 0) throw new KernelError(-failed, path)
    }
  }
}
const errnoOf = (error: unknown): number =>
  error instanceof CannotBring ? -error.errno : -Errno.IO
