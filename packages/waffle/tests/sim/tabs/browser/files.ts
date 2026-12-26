/** The site's files, as one client of them sees them. Each answer of the browser takes a turn of its own. */
import type { Directory, DiskFile } from "../../../../store/disk/disk-file.ts"
import { type FakeOpfsDirectory, type OpfsClient, type Origin } from "../../engine.ts"

export interface Reach {
  readonly origin: Origin
  readonly client: OpfsClient
  /** Resolves in a later turn of the client. */
  answer(): Promise<void>
  /**
   * A question of this client, to make the site's own file or to open it, has broken all of the site's files. `isInTime`: when it was
   * asked, its folder was still the site's. A clear came before the answer, and nobody can take a question back.
   */
  breaks(isInTime: boolean): void
  /** The client has asked in vain, and the site's files are broken. */
  refused(): void
  /** The client has the site's own file open now. */
  opened(): void
  closed(): void
  /** The client is about to write this to the site's own file. */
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
    await this.reach.answer()
    return this.inside.isSameEntry((other as SiteDirectory).inside)
  }
  async *keys(): AsyncIterable<string> {
    await this.reach.answer()
    for (const { name } of await this.heard(Array.fromAsync(this.inside.values()))) yield name
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<object> {
    const entry = await this.ask(() => this.inside.getFileHandle(name, options))
    return {
      createSyncAccessHandle: async () => {
        const handle = await this.ask(() => entry.createSyncAccessHandle())
        this.reach.opened()
        return this.watched(handle as unknown as DiskFile, name)
      },
    }
  }
  private async ask<T>(work: () => Promise<T>): Promise<T> {
    const { origin } = this.reach
    const isInTime = this.version === origin.filesVersion
    await this.reach.answer()
    const wasBroken = origin.opfs.originBroken
    // It breaks the files at once, if it does.
    const answer = work()
    if (!wasBroken && origin.opfs.originBroken) this.reach.breaks(isInTime)
    return this.heard(answer)
  }
  private async heard<T>(answer: Promise<T>): Promise<T> {
    try {
      return await answer
    } catch (error) {
      if (this.reach.origin.opfs.originBroken) this.reach.refused()
      throw error
    }
  }
  async removeEntry(name: string): Promise<void> {
    await this.reach.answer()
    await this.heard(this.inside.removeEntry(name))
  }
  /** A file that a clear has taken from the site can still be written, and nobody will ever read it. */
  private watched(handle: DiskFile, name: string): DiskFile {
    const { reach } = this
    const { opfs } = reach.origin
    return {
      read: (into, options) => handle.read(into, options),
      write(from, options) {
        const before = opfs.peekFile(name)
        if (before) reach.writes(from, before)
        return handle.write(from, options)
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
