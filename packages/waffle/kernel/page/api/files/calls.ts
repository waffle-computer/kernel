/** The plain file calls of the page, once their arguments are checked and the system runs. */
import { NONE } from "../../../tables/layout.ts"
import { toStore } from "../../own/files/paths.ts"
import { bringLate, isPending } from "../../own/late/elsewhere.ts"
import { PageStore } from "../../own/store.ts"
import type { Supplies } from "../../own/supplies.ts"
import type { Entry, PathStat, ResolvedEntry } from "../../types/files.ts"
import type { SyncResult } from "../../types/rooted.ts"
import type { Started } from "../page.ts"
import type { WriteOrder } from "./options.ts"
import { entryOf, resolvedOf, statOf, syncResults } from "./views.ts"

export class FileCalls {
  readonly store: PageStore
  constructor(
    private readonly started: Started,
    private readonly supplies: Supplies,
    /** Aborted when the runtime loses its volume. */
    private readonly lost: AbortSignal,
  ) {
    const { files, steps, saving } = started
    this.store = new PageStore(files, steps, saving)
  }
  /** Settled when the calls so far are done with the files. What the app or the disk still has to do for them is not waited for. */
  done(): Promise<void> {
    return this.started.steps.settled()
  }
  async read(
    path: string,
    maxBytes: number | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array<ArrayBuffer> | undefined> {
    for (;;) {
      signal?.throwIfAborted()
      const found = await this.store.contents.read(path, maxBytes)
      signal?.throwIfAborted()
      if (!found || !("source" in found)) return found
      const { image, files, bring } = this.started
      const index = image.find(found.source)
      // Nobody puts those into the store before somebody writes to the file.
      if (index !== NONE) return new Uint8Array(image.bytesOf(index))
      const { supplies, lost } = this
      await bringLate({ bring, files, supplies, lost }, found, toStore(path), signal)
    }
  }
  async write(path: string, order: WriteOrder): Promise<void> {
    const { contents, saving } = this.store
    const { bytes, ifContent, isDurable: toDisk } = order
    if (ifContent) await contents.writeIf(path, ifContent, bytes, toDisk)
    else await contents.write(path, bytes, { ...order, toDisk })
    if (toDisk) await saving.sync()
  }
  remove(path: string, expected: Uint8Array<ArrayBuffer> | undefined): Promise<boolean> {
    const { contents, tree } = this.store
    return expected ? contents.removeIf(path, expected) : tree.remove(path)
  }
  async stat(path: string, follow: boolean): Promise<PathStat | undefined> {
    const { image } = this.started
    const found = await this.store.tree.find(path, follow)
    return found && statOf(found, isPending({ image, supplies: this.supplies }, found.stat))
  }
  async lookup(path: string): Promise<Entry | undefined> {
    const found = await this.store.tree.lookup(path)
    return found && entryOf(found)
  }
  async resolve(path: string): Promise<ResolvedEntry | undefined> {
    const found = await this.store.tree.resolve(path)
    return found && resolvedOf(found)
  }
  async sync(): Promise<SyncResult[]> {
    try {
      return syncResults(await this.store.saving.all())
    } finally {
      await this.started.tellWatchers()
    }
  }
}
