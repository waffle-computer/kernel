/** The site's files, as one client of them sees them. Each answer of the browser takes a turn of its own. */
import type { Directory, DiskFile } from "../../../../store/disk/disk-file.ts"
import type { Folder } from "../../../../store/older-workspace.ts"
import { type FakeOpfsDirectory, type OpfsClient, type Origin } from "../../engine.ts"

export interface Reach {
  /** Compares folders without asking the browser, by names that a clear leaves as they were. A file from before a clear isn't found. */
  readonly isFirefox?: boolean
  readonly origin: Origin
  readonly client: OpfsClient
  /** Settles in a later turn of the client. */
  answer(): Promise<void>
  /** In Firefox: a clear has taken the file that the client found. */
  lacks(error: DOMException): void
  /**
   * A question of this client about its folder or its file has broken all of the site's files. `isInTime`: when it was
   * asked, its folder was still the site's. A clear came before the answer, and nobody can take a question back.
   */
  breaks(isInTime: boolean): void
  /** Such a question has deleted what others made after the clear. */
  deletes(isInTime: boolean): void
  /** The client has asked in vain, and the site's files are broken. */
  refused(): void
  /** The client has the site's own file open now. */
  opened(): void
  closed(): void
  /** The client is about to write this to the site's own file. In Firefox it has written it. */
  writes(bytes: Uint8Array, before: Uint8Array): void
}

export const storageOf = (reach: Reach): object => ({
  getDirectory: async () => {
    await reach.answer()
    return new SiteDirectory(reach, reach.origin.opfs.handle(reach.client))
  },
  estimate: async () => ({}),
})

class SiteDirectory implements Directory {
  private readonly version: number
  constructor(
    private readonly reach: Reach,
    private readonly inside: FakeOpfsDirectory,
  ) {
    this.version = reach.origin.filesVersion
  }
  async isSameEntry(other: Directory): Promise<boolean> {
    if (!this.reach.isFirefox) await this.reach.answer()
    return this.inside.isSameEntry((other as SiteDirectory).inside)
  }
  async *keys(): AsyncIterable<string> {
    for (const { name } of await this.ask(() => Array.fromAsync(this.inside.values()))) yield name
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<object> {
    const entry = await this.ask(() => this.inside.getFileHandle(name, options))
    const version = this.reach.origin.filesVersion
    return {
      createSyncAccessHandle: async () => {
        const handle = await this.ask(() => {
          if (this.reach.isFirefox && version !== this.reach.origin.filesVersion)
            return this.lacksFile()
          return entry.createSyncAccessHandle()
        })
        this.reach.opened()
        return this.watched(handle as unknown as DiskFile, name)
      },
      getFile: () => this.ask(() => entry.getFile()),
    }
  }
  private lacksFile(): Promise<never> {
    const error = new DOMException("Entry not found", "NotFoundError")
    this.reach.lacks(error)
    return Promise.reject(error)
  }
  /** Its folder is still the site's. */
  private get isCurrent(): boolean {
    return this.version === this.reach.origin.filesVersion
  }
  private get hasFiles(): boolean {
    return this.reach.origin.opfs.names().length > 0
  }
  private async ask<T>(work: () => Promise<T>): Promise<T> {
    const { reach } = this
    const { opfs } = reach.origin
    const isInTime = this.isCurrent
    await reach.answer()
    const [hadFiles, wasBroken] = [this.hasFiles, opfs.originBroken]
    const [answer] = await Promise.allSettled([work()])
    if (!wasBroken && opfs.originBroken) reach.breaks(isInTime)
    if (!this.isCurrent && hadFiles && !this.hasFiles) reach.deletes(isInTime)
    if (answer.status === "fulfilled") return answer.value
    if (opfs.originBroken) reach.refused()
    throw answer.reason
  }
  async getDirectoryHandle(name: string): Promise<Folder> {
    return new SiteDirectory(this.reach, await this.ask(() => this.inside.getDirectoryHandle(name)))
  }
  removeEntry(name: string): Promise<void> {
    return this.ask(() => this.inside.removeEntry(name))
  }
  /** A file that a clear has taken from the site can still be written, and nobody will ever read it. */
  private watched(handle: DiskFile, name: string): DiskFile {
    const { reach } = this
    const { opfs } = reach.origin
    return {
      read: (into, options) => handle.read(into, options),
      write(from, options) {
        const before = opfs.peekFile(name)
        // In Firefox a clear closes the handle while its file is still there, so a refused write would count as a save.
        const count = reach.isFirefox ? handle.write(from, options) : undefined
        if (before) reach.writes(from, before)
        return count ?? handle.write(from, options)
      },
      flush: () => handle.flush(),
      getSize: () => handle.getSize(),
      truncate: (size) => handle.truncate(size),
      close() {
        handle.close()
        reach.closed()
      },
    }
  }
}
