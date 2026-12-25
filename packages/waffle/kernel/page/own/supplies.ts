/** Where the page finds files that come later. Each group that has such files names their sources here. */
import { StoreErrno as Errno } from "../../core.ts"
import { CannotBring, type Supplier } from "../../late/pending.ts"
import { hexOf } from "../../late/source.ts"

/** Gives the contents that a source stands for. `signal` says that nobody waits for them any more. */
export type Bring = (source: Int32Array, signal: AbortSignal) => Promise<Uint8Array>

/** Puts contents that no source here stands for into the open file `handle`. */
export type Fetch = (handle: number, signal: AbortSignal) => Promise<void>
/** Puts missing names into the file system. */
export type Names = Required<Pick<Supplier, "name" | "look">>

export class Supplies implements Supplier {
  /** Who is asked last, if anybody. */
  fetch: Fetch | undefined
  names: Names | undefined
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
  /** Who has these contents. Nothing when only `fetch` can bring them. */
  bringOf(source: Int32Array): Bring | undefined {
    const [bring] = this.known.get(hexOf(source)) ?? []
    return bring
  }
  readonly contents = async (
    source: Int32Array,
    signal: AbortSignal,
    handle: number,
  ): Promise<Uint8Array | undefined> => {
    const bring = this.bringOf(source)
    if (bring) return bring(source, signal)
    if (!this.fetch) throw new CannotBring(Errno.IO)
    await this.fetch(handle, signal)
    return undefined
  }
  readonly name = async (path: string, signal: AbortSignal): Promise<void> =>
    this.names?.name(path, signal)
  readonly look = (): void => this.names?.look()
}
