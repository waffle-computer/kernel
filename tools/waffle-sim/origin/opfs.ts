import {
  type FakeFile,
  type FakeOpfsHooks,
  type FakeSyncAccessHandle,
  type OpfsClient,
  SyncHandle,
} from "./opfs-handles.ts"

/** An entry of an OPFS directory. */
type OpfsEntry = Pick<FileSystemHandle, "kind" | "name">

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

/** Each handle's path from the root, which `isSameEntry` compares. */
const handlePaths = new WeakMap<object, string>()

function isSameEntry(handle: object, other: unknown): boolean {
  if (typeof other !== "object" || other === null) return false
  return handlePaths.get(other) === handlePaths.get(handle)
}

/** Each root handle given out, by its `cloneId`. */
const roots: WeakRef<FakeOpfsDirectory>[] = []

/** The client each view belongs to. No field of it, which a message would then have to clone. */
const viewClients = new WeakMap<object, OpfsClient>()

/**
 * What a browser makes of the root handle that `clone` was made from. A clone made by this realm's
 * message ports has only the handle's own data, so its receiver asks here.
 */
export function receivedHandle(clone: unknown): FakeOpfsDirectory {
  const handle = roots[(clone as FakeOpfsDirectory).cloneId]?.deref()
  if (!handle) throw new Error("Not a clone of a fake directory handle")
  return handle.received()
}

/**
 * What WebKit raises for a call through a handle from before its network process restarted, and for
 * a comparison through a clone of a handle from before a clear.
 */
function invalidHandleError(): DOMException {
  return new DOMException("Handle is invalid", "InvalidStateError")
}

/** What WebKit raises for every call through a handle from before site data was cleared. */
function severedError(): DOMException {
  return new DOMException(
    "The operation failed for an unknown transient reason (e.g. out of memory).",
    "UnknownError",
  )
}

/**
 * An in-memory OPFS root for `navigator.storage.getDirectory()`: nested directories, files,
 * `getFile()`, `values()`, recursive `removeEntry()`, and exclusive synchronous access handles
 * that throw `NoModificationAllowedError` (or `hooks.contentionError`) while another handle is
 * open on the same file. Handles locate their entry by path, as Chromium, Firefox and WebKit do:
 * `isSameEntry` compares paths within a bucket, and a file handle's `getFile()` reads whatever file its path
 * reaches now, or fails `NotFoundError` when nothing does. `clearBucket()` clears site data the way
 * Chromium 159 does, stale handles and all, and `clearAndSever()` the way WebKit 27.2 does.
 *
 * A directory reached through a client's own root handle, `handle(client)`, is a view of the
 * directory that carries the client, so every sync handle opened below it belongs to that client.
 */
export class FakeOpfsDirectory {
  readonly kind = "directory" as const
  private readonly directories = new Map<string, FakeOpfsDirectory>()
  private readonly files = new Map<string, FakeFile>()

  private readonly root: FakeOpfsDirectory
  /** The directory itself, which a view of it inherits. */
  private readonly node: FakeOpfsDirectory = this
  /** On a root handle: what its clone in a message names it by. */
  cloneId = -1
  /** The root's current bucket; any other directory's, the bucket it was made in. */
  private bucket: number
  /** On the root: a stale handle broke the origin, and every directory create fails. */
  private broken = false
  /** On the root: OPFS was used again since the last clear. */
  private reopened = false
  /** On the root: the last clear severed every handle from before it. */
  private severs = false
  /** On the root: how often the browser's storage process restarted; on a root handle, until then. */
  private restarts = 0
  /** Whether this handle came in a message. */
  private isClone = false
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
   * Restart the process behind the storage as WebKit 27.2 can: nothing is cleared, but every call
   * through a root handle from before fails with `InvalidStateError`. Handles below the root, and
   * open sync handles, keep working here, which WebKit's do not.
   */
  restartProcess(): void {
    this.restarts++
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

  /** Whether this is a root handle from before the storage process restarted. */
  private get outlived(): boolean {
    return this.prefix === "" && this.restarts !== this.root.restarts
  }

  /** Whether the origin is broken: a stale handle created, opened or removed after a clear. */
  get originBroken(): boolean {
    return this.root.broken
  }

  /** What `getDirectory()` answers `client` now: a handle on the root that a clear makes stale. */
  handle(client?: OpfsClient): FakeOpfsDirectory {
    const handle = this.root.view(client)
    handle.bucket = this.root.bucket
    handle.restarts = this.root.restarts
    handle.cloneId = roots.push(new WeakRef(handle)) - 1
    return handle
  }

  /** On a view: the client whose handle this is. */
  private get client(): OpfsClient | undefined {
    return viewClients.get(this)
  }

  /** `client`'s own handle on this directory. It inherits all else, a method a test replaced too. */
  private view(client: OpfsClient | undefined): FakeOpfsDirectory {
    const view = Object.create(this.node) as FakeOpfsDirectory
    if (client) viewClients.set(view, client)
    handlePaths.set(view, this.prefix)
    return view
  }

  /** A call through this handle on `name`; `writes` when it creates, opens or removes. */
  private reach(name: string, writes: boolean): void {
    if (this.outlived) throw invalidHandleError()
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
    if (dir !== this.node) throw notFound(this.prefix)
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

  /** This handle as another realm has it from a message. */
  received(): FakeOpfsDirectory {
    const clone = Object.create(this) as FakeOpfsDirectory
    clone.isClone = true
    handlePaths.set(clone, this.prefix)
    return clone
  }

  async isSameEntry(other: unknown): Promise<boolean> {
    if (this.outlived || (this.isClone && this.severed(this.bucket))) throw invalidHandleError()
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

  /** The path of a file at or below this directory that a handle holds. */
  private heldBelow(): string | undefined {
    for (const [name, file] of this.files) if (file.holder) return this.childPath(name)
    for (const dir of this.directories.values()) {
      const held = dir.heldBelow()
      if (held !== undefined) return held
    }
    return undefined
  }

  /** Report that a handle holds the file at `path`, and answer the error a removal of it meets. */
  private refusal(name: string, path: string): DOMException {
    this.hooks.onHeld?.(path)
    return lockedError(name)
  }

  /** Every name here, read past what a clear or a broken origin does to a page's listing. */
  names(): string[] {
    return Array.from(this.directories.keys()).concat(Array.from(this.files.keys()))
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
    this.files.set(name, { bytes: bytes.slice() })
  }

  async getDirectoryHandle(name: string, options?: CreateOption): Promise<FakeOpfsDirectory> {
    const path = this.childPath(name)
    this.hooks.onGetDirectory?.(path, Boolean(options?.create))
    this.reach(name, Boolean(options?.create))
    this.requireAttached()
    if (options?.create && this.root.broken) throw brokenOriginError()
    this.root.reopened ||= options?.create === true
    const found = this.directories.get(name)
    if (found) return this.sameClient(found)
    if (!options?.create) throw notFound(name)
    const created = new FakeOpfsDirectory(this.hooks, path, this.root)
    this.directories.set(name, created)
    return this.sameClient(created)
  }

  private sameClient(directory: FakeOpfsDirectory): FakeOpfsDirectory {
    return this.client ? directory.view(this.client) : directory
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
      file = { bytes: new Uint8Array() }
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
      createSyncAccessHandle: async (): Promise<FakeSyncAccessHandle> => {
        const opening = this.hooks.onOpenSyncAccessHandle?.(path)
        if (opening) await opening
        this.reach(name, true)
        if (opened.holder) {
          const refused = this.refusal(name, path)
          throw this.hooks.contentionError?.(name) ?? refused
        }
        const client = this.client ?? this.hooks.client?.()
        const handle = new SyncHandle({
          file: opened,
          path,
          hooks: this.hooks,
          client,
          requireOpen,
        })
        this.hooks.onSyncHandleOpened?.(path)
        return handle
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
      if (file.holder) throw this.refusal(name, path)
      this.files.delete(name)
      return
    }
    const dir = this.directories.get(name)
    if (!dir) throw notFound(name)
    // An open file below comes first in every engine, also when the directory is not empty.
    const held = dir.heldBelow()
    if (held !== undefined) throw this.refusal(name, held)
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
