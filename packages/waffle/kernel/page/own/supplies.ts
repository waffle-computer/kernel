/** Where the page finds the contents of files that come later. Each group that has such files names their sources here. */
import { StoreErrno as Errno } from "../../core.ts"
import { CannotBring, type Supplier } from "../../late/pending.ts"
import { hexOf } from "../../late/source.ts"

/** Gives the contents that a source stands for. `signal` says that nobody waits for them any more. */
export type Bring = (source: Int32Array, signal: AbortSignal) => Promise<Uint8Array>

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
}
