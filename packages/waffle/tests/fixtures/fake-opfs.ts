import { AsyncLocalStorage } from "node:async_hooks"
import type { OpfsEntry } from "../../vfs/diskfs/storage-availability.js"

/**
 * An in-memory OPFS root for `navigator.storage.getDirectory()`: nested directories, files,
 * `getFile()`, `values()`, recursive `removeEntry()`, and exclusive synchronous access handles
 * that throw `NoModificationAllowedError` (or `hooks.contentionError`) while another handle is
 * open on the same file. Handles locate their entry by path, as Chromium, Firefox and WebKit do:
 * `isSameEntry` compares paths within a bucket, and a file handle's `getFile()` reads whatever file its path
 * reaches now, or fails `NotFoundError` when nothing does. `clearBucket()` clears site data the way
 * Chromium 159 does, stale handles and all, and `clearAndSever()` the way WebKit 27.2 does.
 */
interface FakeFile {
  bytes: Uint8Array
  locked: boolean
  /** Lock checks a released handle still fails, as Firefox frees a stopped Worker's late. */
  lingering?: number
}

/** Whether `file` is held now. A lingering release holds through that many checks, then lets go. */
function held(file: FakeFile): boolean {
  if (!file.locked || file.lingering === undefined) return file.locked
  if (file.lingering-- > 0) return true
  file.locked = false
  file.lingering = undefined
  return false
}

interface CreateOption {
  readonly create?: boolean
}

interface RemoveOption {
  readonly recursive?: boolean
}

function notFound(name: string): DOMException {
  return new DOMException(`${name} not found`, "NotFoundError")
}

/** What Chromium raises for every directory create or listing once a stale bucket's handle broke the origin. */
function brokenOriginError(): DOMException {
  return new DOMException(
    "An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.",
    "InvalidStateError",
  )
}

function lockedError(name: string): DOMException {
  return new DOMException(
    `${name} is locked by another SyncAccessHandle`,
    "NoModificationAllowedError",
  )
}

export interface FakeOpfsHooks {
  /** Runs before a sync handle reads `name` or its size; a throw fails the read. */
  read?(name: string): void
  /** Runs before a sync handle writes to `name`; a throw fails the write. */
  write?(name: string): void
  /** Whether a write to `name` stores nothing and answers 0, as Firefox's does over its quota. */
  writesNothing?(name: string): boolean
  /** Runs before a sync handle sets the length of `name`; a throw fails the change. */
  truncate?(name: string, size: number): void
  flush?(name: string): void
  close?(name: string): void
  onGetDirectory?(path: string, create: boolean): void
  /** The lookup waits for a returned promise, as on a slow disk. */
  onGetFile?(path: string, create: boolean): void | Promise<void>
  onReadFile?(path: string): void
  /** The open waits for a returned promise, as on a slow disk. */
  onOpenSyncAccessHandle?(path: string): void | Promise<void>
  /** A sync handle opened on `path`; `close` reports each one closed. */
  onSyncHandleOpened?(path: string): void
  /** The error a second handle on a held file meets, as an engine other than Chromium raises it. */
  contentionError?(name: string): DOMException | undefined
  onRemoveEntry?(path: string): void
  /** A listing of the directory at `path` starts. */
  onList?(path: string): void
}

/**
 * The sync handles one agent, such as a fake I/O Worker, opened. A browser releases them all when
 * the agent's Worker stops, without a `close()` call: `release()` does the same.
 */
export class SyncHandleOwner {
  private readonly releases = new Set<(lingering?: number) => void>()

  adopt(release: (lingering?: number) => void): void {
    this.releases.add(release)
  }

  /** A handle closed itself: the agent no longer holds it. */
  forget(release: (lingering?: number) => void): void {
    this.releases.delete(release)
  }

  /** Whether the agent still holds a handle it never closed. */
  get holding(): boolean {
    return this.releases.size > 0
  }

  /** Each handle still fails `lingering` lock checks after the stop, then lets go. */
  release(lingering = 0): void {
    for (const release of this.releases) release(lingering)
    this.releases.clear()
  }
}

/** The agent whose code is running: a sync handle opened now belongs to it. */
export const syncHandleOwners = new AsyncLocalStorage<SyncHandleOwner>()

/** Each handle's path from the root, which `isSameEntry` compares. */
const handlePaths = new WeakMap<object, string>()

function isSameEntry(handle: object, other: unknown): boolean {
  if (typeof other !== "object" || other === null) return false
  return handlePaths.get(other) === handlePaths.get(handle)
}

/** What WebKit raises for every call through a handle from before site data was cleared. */
function severedError(): DOMException {
  return new DOMException(
    "The operation failed for an unknown transient reason (e.g. out of memory).",
    "UnknownError",
  )
}

/** `requireOpen` throws when the browser closed the handle itself. */
function syncAccessHandle(
  file: FakeFile,
  name: string,
  hooks: FakeOpfsHooks,
  requireOpen: () => void,
) {
  let closed = false
  const release = (lingering = 0) => {
    if (closed) return false
    closed = true
    if (lingering > 0) file.lingering = lingering
    else file.locked = false
    return true
  }
  const owner = syncHandleOwners.getStore()
  owner?.adopt(release)
  return {
    getSize(): number {
      requireOpen()
      hooks.read?.(name)
      return file.bytes.byteLength
    },
    read(into: Uint8Array, options?: { readonly at?: number }): number {
      requireOpen()
      hooks.read?.(name)
      const at = options?.at ?? 0
      const count = Math.max(0, Math.min(into.byteLength, file.bytes.byteLength - at))
      into.set(file.bytes.subarray(at, at + count))
      return count
    },
    write(bytes: Uint8Array, options?: { readonly at?: number }): number {
      requireOpen()
      hooks.write?.(name)
      if (hooks.writesNothing?.(name)) return 0
      const at = options?.at ?? 0
      const end = Math.max(file.bytes.byteLength, at + bytes.byteLength)
      const next = new Uint8Array(end)
      next.set(file.bytes)
      next.set(bytes, at)
      file.bytes = next
      return bytes.byteLength
    },
    truncate(size: number): void {
      requireOpen()
      hooks.truncate?.(name, size)
      const next = new Uint8Array(size)
      next.set(file.bytes.subarray(0, Math.min(size, file.bytes.byteLength)))
      file.bytes = next
    },
    flush: () => {
      requireOpen()
      hooks.flush?.(name)
    },
    close: () => {
      if (!release()) return
      owner?.forget(release)
      hooks.close?.(name)
    },
  }
}

export class FakeOpfsDirectory {
  readonly kind = "directory" as const
  private readonly directories = new Map<string, FakeOpfsDirectory>()
  private readonly files = new Map<string, FakeFile>()

  private readonly root: FakeOpfsDirectory
  /** The root's current bucket; any other directory's, the bucket it was made in. */
  private bucket: number
  /** On the root: a stale handle broke the origin, and every directory create fails. */
  private broken = false
  /** On the root: OPFS was used again since the last clear. */
  private reopened = false
  /** On the root: the last clear severed every handle from before it. */
  private severs = false
  /** On the root: a clear has started and cannot end. */
  private stalled = false

  constructor(
    private readonly hooks: FakeOpfsHooks = {},
    private readonly prefix = "",
    root?: FakeOpfsDirectory,
  ) {
    this.root = root ?? this
    this.bucket = root?.bucket ?? 0
    handlePaths.set(this, prefix)
  }

  /**
   * Clear site data with every storage type, as Chromium 159 does: everything under the root goes
   * and the origin gets a new bucket at the same path. Open sync handles keep their files, which
   * no path reaches again. A create, a sync handle open or a remove through a handle made before
   * this fails `NotFoundError` and breaks the origin: every directory create after it fails
   * `InvalidStateError` until the site is cleared again. The fake models lookup failures. Only the
   * persistent browser tests exercise Chromium deleting the new bucket's files on a stale read.
   * Calls on the root itself always reach the new bucket. `handle()` is what a page gets.
   */
  clearBucket(): void {
    this.clearFiles()
    this.bucket++
    this.reopened = false
    this.broken = false
  }

  /** Clear only the site's files, as Chromium can: handles from before keep working. */
  clearFiles(): void {
    this.files.clear()
    this.directories.clear()
  }

  /**
   * Clear site data as WebKit 27.2 does: every call through a handle from before fails with
   * `UnknownError`, the browser closes the sync handles, and the origin keeps working.
   */
  clearAndSever(): void {
    this.clearBucket()
    this.severs = true
  }

  /**
   * Start to clear site data as Firefox 159 does while a file is being opened: the browser closes
   * the sync handles, the files are still there, and no file open under way or started since returns.
   */
  stallClear(): void {
    this.stalled = true
  }

  /** Whether a handle made in `bucket` was severed by a clear since. */
  private severed(bucket: number): boolean {
    return this.root.severs && bucket !== this.root.bucket
  }

  /** Whether the origin is broken: a stale handle created, opened or removed after a clear. */
  get originBroken(): boolean {
    return this.root.broken
  }

  /** What `getDirectory()` answers now: a handle on the root that a clear makes stale. */
  handle(): FakeOpfsDirectory {
    const handle = Object.create(this.root) as FakeOpfsDirectory
    handle.bucket = this.root.bucket
    handlePaths.set(handle, this.prefix)
    return handle
  }

  /** A call through this handle on `name`; `writes` when it creates, opens or removes. */
  private reach(name: string, writes: boolean): void {
    if (this !== this.root && this.severed(this.bucket)) throw severedError()
    if (this !== this.root && this.bucket !== this.root.bucket) {
      if (writes) this.root.broken = true
      throw notFound(name)
    }
  }

  /** Fail unless this directory's path still leads to it: nothing is found in, or added to, one removed. */
  private requireAttached(): void {
    if (this.prefix === "") return
    const names = this.prefix.split("/")
    let dir: FakeOpfsDirectory | undefined = this.root
    for (const name of names) dir = dir?.directories.get(name)
    if (dir !== this) throw notFound(this.prefix)
  }

  /** The file `path` reaches from the root now. */
  private fileAt(path: string): FakeFile {
    const names = path.split("/")
    const fileName = names.pop() ?? ""
    let dir: FakeOpfsDirectory | undefined = this.root
    for (const name of names) {
      dir = dir.directories.get(name)
      if (!dir) throw notFound(name)
    }
    const file = dir.files.get(fileName)
    if (!file) throw notFound(fileName)
    return file
  }

  async isSameEntry(other: unknown): Promise<boolean> {
    return (
      other instanceof FakeOpfsDirectory && this.bucket === other.bucket && isSameEntry(this, other)
    )
  }

  /**
   * The browser deletes `name` and everything under it while handles on it stay open, as Clear
   * site data does: open sync handles keep their files, which no path reaches again.
   */
  evict(name: string): void {
    if (!this.files.delete(name) && !this.directories.delete(name)) throw notFound(name)
  }

  private childPath(name: string): string {
    return this.prefix ? `${this.prefix}/${name}` : name
  }

  private hasLockedDescendant(): boolean {
    for (const file of this.files.values()) {
      if (held(file)) return true
    }
    for (const dir of this.directories.values()) {
      if (dir.hasLockedDescendant()) return true
    }
    return false
  }

  /** Simulate OS/browser release of all SyncAccessHandles owned by a terminated worker. */
  releaseAllLocks(): void {
    for (const file of this.files.values()) {
      file.locked = false
      file.lingering = undefined
    }
    for (const dir of this.directories.values()) dir.releaseAllLocks()
  }

  hasDirectory(name: string): boolean {
    return this.directories.has(name)
  }

  hasFile(name: string): boolean {
    return this.files.has(name)
  }

  /** Put an empty directory at `name`, as an earlier page left it. */
  addDirectory(name: string): void {
    this.root.reopened = true
    this.directories.set(name, new FakeOpfsDirectory(this.hooks, this.childPath(name), this.root))
  }

  peekDirectory(name: string): FakeOpfsDirectory | undefined {
    return this.directories.get(name)
  }

  peekFile(name: string): Uint8Array | undefined {
    return this.files.get(name)?.bytes.slice()
  }

  setFile(name: string, bytes: Uint8Array): void {
    const existing = this.files.get(name)
    if (existing) {
      existing.bytes = bytes.slice()
      return
    }
    this.files.set(name, { bytes: bytes.slice(), locked: false })
  }

  async getDirectoryHandle(name: string, options?: CreateOption): Promise<FakeOpfsDirectory> {
    const path = this.childPath(name)
    this.hooks.onGetDirectory?.(path, Boolean(options?.create))
    this.reach(name, Boolean(options?.create))
    this.requireAttached()
    if (options?.create && this.root.broken) throw brokenOriginError()
    this.root.reopened ||= options?.create === true
    const found = this.directories.get(name)
    if (found) return found
    if (!options?.create) throw notFound(name)
    const created = new FakeOpfsDirectory(this.hooks, path, this.root)
    this.directories.set(name, created)
    return created
  }

  async getFileHandle(name: string, options?: CreateOption) {
    const path = this.childPath(name)
    const lookup = this.hooks.onGetFile?.(path, Boolean(options?.create))
    if (lookup) await lookup
    this.reach(name, Boolean(options?.create))
    this.requireAttached()
    if (this.root.stalled && options?.create) return new Promise<never>(() => {})
    let file = this.files.get(name)
    if (!file && !options?.create) throw notFound(name)
    if (!file) {
      file = { bytes: new Uint8Array(), locked: false }
      this.files.set(name, file)
    }
    const opened = file
    const bucket = this.root.bucket
    const requireOpen = () => {
      if (this.severed(bucket) || this.root.stalled)
        throw new DOMException("AccessHandle is closed", "InvalidStateError")
    }
    const handle = {
      kind: "file" as const,
      isSameEntry: async (other: unknown) => isSameEntry(handle, other),
      getFile: async () => {
        this.hooks.onReadFile?.(path)
        if (this.severed(bucket)) throw severedError()
        return new Blob([this.fileAt(path).bytes.slice()])
      },
      createSyncAccessHandle: async () => {
        const opening = this.hooks.onOpenSyncAccessHandle?.(path)
        if (opening) await opening
        this.reach(name, true)
        if (held(opened)) throw this.hooks.contentionError?.(name) ?? lockedError(name)
        opened.locked = true
        this.hooks.onSyncHandleOpened?.(path)
        return syncAccessHandle(opened, name, this.hooks, requireOpen)
      },
    }
    handlePaths.set(handle, path)
    return handle
  }

  async removeEntry(name: string, options?: RemoveOption): Promise<void> {
    const path = this.childPath(name)
    this.hooks.onRemoveEntry?.(path)
    this.reach(name, true)
    const file = this.files.get(name)
    if (file) {
      if (held(file)) throw lockedError(name)
      this.files.delete(name)
      return
    }
    const dir = this.directories.get(name)
    if (!dir) throw notFound(name)
    // An open file below comes first in every engine, also when the directory is not empty.
    if (dir.hasLockedDescendant()) throw lockedError(name)
    if (!options?.recursive && (dir.files.size > 0 || dir.directories.size > 0)) {
      throw new DOMException(`${name} is not empty`, "InvalidModificationError")
    }
    this.directories.delete(name)
  }

  /**
   * The only listing here. `entries()` and iterating the handle itself can crash a page in WebKit:
   * see `ListedDirectory`. Through a root from before a clear, Chromium answers `InvalidStateError`
   * instead of `NotFoundError` once a page used OPFS again, even though the new page can still create files.
   */
  async *values(): AsyncIterableIterator<OpfsEntry> {
    this.hooks.onList?.(this.prefix)
    const stale = this !== this.root && this.bucket !== this.root.bucket
    if (stale && this.prefix === "" && this.root.reopened && !this.root.severs)
      throw brokenOriginError()
    this.reach(this.prefix, false)
    if (this.root.broken) throw brokenOriginError()
    this.root.reopened = true
    for (const name of this.directories.keys()) {
      yield { name, kind: "directory" }
    }
    for (const name of this.files.keys()) {
      yield { name, kind: "file" }
    }
  }
}
