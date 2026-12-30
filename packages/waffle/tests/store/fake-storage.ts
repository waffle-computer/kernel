import type { Directory, DiskFile, SiteStorage } from "../../store/disk/disk-file.ts"
import type { Folder } from "../../store/disk/older-workspace.ts"
import { MemoryFile } from "./memory-file.ts"

/** What is in a folder: files have only a name. */
export interface Tree {
  readonly [name: string]: Tree | typeof FILE
}
export const FILE = "file"
/** One of which every call is noted in `asked`. */
class FakeFolder implements Folder {
  constructor(
    private readonly tree: Tree,
    private readonly ask: (what: string) => void,
    private readonly path: string,
  ) {}
  async *keys(): AsyncIterable<string> {
    this.ask(`list ${this.path}`)
    yield* Object.keys(this.tree)
  }
  async getDirectoryHandle(name: string): Promise<Folder> {
    const path = `${this.path}/${name}`
    this.ask(`look for ${path}`)
    // As Chromium does.
    if (name.includes("/")) throw new TypeError("Name is not allowed.")
    const found = this.tree[name]
    if (found === undefined) throw new DOMException("no such folder", "NotFoundError")
    if (found === FILE) throw new DOMException("this is a file", "TypeMismatchError")
    return new FakeFolder(found, this.ask, path)
  }
}

/** A site's storage of which every call is noted. The browser's process behind it can restart, and the site can be cleared. */
export class FakeStorage implements SiteStorage {
  files = new Map<string, MemoryFile>()
  /** Beside the files. */
  folders: Tree = {}
  /** Comes before the answer to each call about them. */
  onFolder = (_what: string): void => {}
  readonly calls: string[] = []
  /** Handles of an earlier run have ended. */
  run = 0
  site = 0
  /** Clears after which the site's root is still the same one, as in Firefox. */
  private clears = 0
  /** Lookups that fail before one works again. */
  failing = 0
  /** Handles that are open. While Firefox clears the site's data it answers nothing until there is none. */
  opened = 0
  isClearing = false
  /** Comparisons that say `false` although nothing was cleared. */
  wrong = 0
  estimated: StorageEstimate | Error = {}

  async estimate(): Promise<StorageEstimate> {
    if (this.estimated instanceof Error) throw this.estimated
    return this.estimated
  }
  /** Until then nobody gets the site's root. */
  answersAfter: Promise<void> | undefined
  async getDirectory(): Promise<Directory> {
    await this.answersAfter
    if (this.isClearing && this.opened > 0)
      throw new DOMException("Abort error when calling GetDirectory", "AbortError")
    if (this.isClearing) {
      this.isClearing = false
      this.files.clear()
    }
    if (this.failing > 0) {
      this.failing--
      throw new DOMException("the process is gone", "UnknownError")
    }
    return new FakeDirectory(this, this.site)
  }
  /** All files are gone and all handles have ended, and nothing else shows it. */
  clearAsFirefox(): void {
    this.clears++
    this.files.clear()
  }
  handle(name: string): DiskFile {
    const { run, clears } = this
    const file = this.files.get(name)!
    this.opened++
    let isOpen = true
    const alive = (): MemoryFile => {
      if (this.run !== run || this.clears !== clears || !isOpen)
        throw new DOMException("the handle has ended", "InvalidStateError")
      return file
    }
    return {
      read: (into, options) => alive().read(into, options),
      write: (from, options) => alive().write(from, options),
      flush: () => alive().flush(),
      getSize: () => alive().getSize(),
      truncate: (size) => alive().truncate(size),
      close: () => {
        if (isOpen) this.opened--
        isOpen = false
      },
    }
  }
}
class FakeDirectory implements Directory {
  private readonly run: number
  constructor(
    private readonly storage: FakeStorage,
    readonly site: number,
  ) {
    this.run = storage.run
  }
  async isSameEntry(other: Directory): Promise<boolean> {
    if (this.run !== this.storage.run)
      throw new DOMException("the root has ended", "InvalidStateError")
    if (this.storage.wrong > 0) {
      this.storage.wrong--
      return false
    }
    return (other as FakeDirectory).site === this.site
  }
  async *keys(): AsyncIterable<string> {
    this.storage.calls.push("keys")
    yield* this.storage.files.keys()
    yield* Object.keys(this.storage.folders)
  }
  getDirectoryHandle(name: string): Promise<Folder> {
    const { storage } = this
    const ask = (what: string): void => {
      storage.calls.push(what)
      storage.onFolder(what)
    }
    return new FakeFolder(storage.folders, ask, "").getDirectoryHandle(name)
  }
  async getFileHandle(name: string, { create = false } = {}): Promise<unknown> {
    this.storage.calls.push(create ? "create" : "look")
    if (!create && !this.storage.files.has(name))
      throw new DOMException("no such file", "NotFoundError")
    if (!this.storage.files.has(name)) this.storage.files.set(name, new MemoryFile())
    return {
      createSyncAccessHandle: async () => this.storage.handle(name),
      getFile: async () => ({ size: this.storage.files.get(name)!.getSize() }),
    }
  }
  async removeEntry(name: string): Promise<void> {
    this.storage.calls.push("remove")
    if (!this.storage.files.delete(name)) throw new DOMException("no such file", "NotFoundError")
  }
}
