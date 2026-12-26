/** The site's files, as one client of them sees them. Each answer of the browser takes a turn of its own. */
import type { Directory, DiskFile } from "../../../../store/disk/disk-file.ts"
import { type FakeOpfsDirectory, type OpfsClient, type Origin } from "../../engine.ts"

export interface Reach {
  readonly origin: Origin
  readonly client: OpfsClient
  /** Resolves in a later turn of the client. */
  answer(): Promise<void>
  /** The client asks for the site's own file, to make it or to open it, and has its answer. */
  asks(): void
  answered(): void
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
  constructor(
    private readonly reach: Reach,
    private readonly inside: FakeOpfsDirectory,
  ) {}
  async isSameEntry(other: Directory): Promise<boolean> {
    await this.reach.answer()
    return this.inside.isSameEntry((other as SiteDirectory).inside)
  }
  async *keys(): AsyncIterable<string> {
    await this.reach.answer()
    for await (const { name } of this.inside.values()) yield name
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
    this.reach.asks()
    try {
      await this.reach.answer()
      return await work()
    } finally {
      this.reach.answered()
    }
  }
  async removeEntry(name: string): Promise<void> {
    await this.reach.answer()
    await this.inside.removeEntry(name)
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
