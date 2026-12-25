/** The plain file calls of the page, once their arguments are checked and the system runs. */
import { NONE } from "../../../core.ts"
import type { Elsewhere } from "../../own/files/contents.ts"
import { PageStore } from "../../own/store.ts"
import type { Entry, PathStat, ResolvedEntry } from "../../types/files.ts"
import type { SyncResult } from "../../types/rooted.ts"
import { notBuilt } from "../not-built.ts"
import type { Started } from "../page.ts"
import type { WriteOrder } from "./options.ts"
import { entryOf, resolvedOf, statOf, syncResults } from "./views.ts"

export class FileCalls {
  readonly store: PageStore
  private readonly image: Started["image"]
  constructor({ files, steps, saving, image }: Started) {
    this.store = new PageStore(files, steps, saving)
    this.image = image
  }
  async read(
    path: string,
    maxBytes: number | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array<ArrayBuffer> | undefined> {
    signal?.throwIfAborted()
    const found = await this.store.contents.read(path, maxBytes)
    signal?.throwIfAborted()
    return found && "source" in found ? this.fromImage(found) : found
  }
  /** The files of the system image are not in the store until somebody writes to them. */
  private fromImage({ source }: Elsewhere): Uint8Array<ArrayBuffer> {
    const index = this.image.find(source)
    if (index === NONE) return notBuilt("filesystem.readFile of a file that comes later")()
    return new Uint8Array(this.image.bytesOf(index))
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
    const found = await this.store.tree.find(path, follow)
    return found && statOf(found)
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
    return syncResults(await this.store.saving.all())
  }
}
