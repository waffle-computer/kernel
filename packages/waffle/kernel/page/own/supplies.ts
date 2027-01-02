/** Where the page finds files that come later. Each group that has such files names their sources here. */
import { Errno } from "../../tables/files.ts"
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
  /** Those of which nobody knows yet how many bytes there are. */
  private readonly unsized = new Set<string>()

  /** Answers how to take it back. `hasSize` says whether the size of a file that awaits them is right. */
  add(source: Int32Array, bring: Bring, hasSize = true): () => void {
    const key = hexOf(source)
    const all = this.known.get(key) ?? new Set()
    this.known.set(key, all.add(bring))
    if (!hasSize) this.unsized.add(key)
    return () => {
      this.unsized.delete(key)
      all.delete(bring)
      if (all.size === 0 && this.known.get(key) === all) this.known.delete(key)
    }
  }
  /** Who has these contents. Nothing when only `fetch` can bring them. */
  bringOf(source: Int32Array): Bring | undefined {
    const all = this.known.get(hexOf(source))
    if (!all) return undefined
    if (all.size === 1) return all.values().next().value
    // A supplier can leave during its download. Only the reader's signal cancels the whole read.
    const available = Array.from(all)
    return async (digest, signal) => {
      let failure: unknown
      for (const bring of available) {
        signal.throwIfAborted()
        try {
          return await bring(digest, signal)
        } catch (error) {
          failure = error
        }
      }
      signal.throwIfAborted()
      throw failure
    }
  }
  /** Whether somebody has these contents and has said how many bytes they are. */
  hasSizeOf(source: Int32Array): boolean {
    const key = hexOf(source)
    return this.known.has(key) && !this.unsized.has(key)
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
