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

/**
 * What Chromium raises for every directory create or listing once a stale bucket's handle broke the origin. Also for an old page that
 * makes a file after a new page has come, or lists the root after a new page has used it, while nothing is broken.
 */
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

/** What was done with the site's files since the last clear. */
const Use = {
  NONE: "none",
  /** Somebody has asked for the root, and has done nothing with it. */
  ASKED: "asked",
  /** Somebody has made, opened, removed, listed or looked for something in it, also in vain. */
  USED: "used",
} as const
type Use = (typeof Use)[keyof typeof Use]

/** What a handle is used for. */
const Call = {
  LOOK: "look",
  LIST: "list",
  CREATE: "create",
  OPEN: "open",
  REMOVE: "remove",
} as const
type Call = (typeof Call)[keyof typeof Call]

/** Through a handle from before the clear, these calls break the origin. Seen in Chromium 159.0.8154.6. */
const BREAKING: Readonly<Record<Use, readonly Call[]>> = {
  [Use.NONE]: [Call.CREATE, Call.OPEN, Call.REMOVE],
  [Use.ASKED]: [Call.LOOK, Call.LIST, Call.REMOVE],
  [Use.USED]: [],
}

/** Each handle's path from the root, which `isSameEntry` compares. */
const handlePaths = new WeakMap<object, string>()

function isSameEntry(handle: object, other: unknown): boolean {
  if (typeof other !== "object" || other === null) return false
  return handlePaths.get(other) === handlePaths.get(handle)
}

/** The client each view belongs to. No field of it, which a message would then have to clone. */
const viewClients = new WeakMap<object, OpfsClient>()

/** What WebKit raises for a call through a handle from before its network process restarted. */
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
  /** The root's current bucket; any other directory's, the bucket it was made in. */
  private bucket: number
  /** On the root: a stale handle broke the origin, and every directory create fails. */
  private broken = false
  /** On the root. */
  private use: Use = Use.NONE
  /** On the root: the last clear severed every handle from before it. */
  private severs = false
  /** On the root: how often the browser's storage process restarted; on a root handle, until then. */
  private restarts = 0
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
   * no path reaches again. A call through a handle made before this finds nothing, except that
   * `getFile()` of a file handle reads a new file at the same path. Some of these calls break the origin: every
   * directory create after that fails `InvalidStateError` until the site is cleared again.
   * `BREAKING` says which ones. It depends on what others have done since the clear. Each of them
   * fails, but for one listing that is empty, see `values()`. Once
   * somebody has used the new root, no such call breaks anything, but each deletes all files made since the
   * clear, and whoever has one open goes on without an error. A sync handle open on a file that was open at the clear
   * does no harm at all: it fails as before, also after that client ended. That Chromium deletes the
   * new files also when an old sync handle closes is left to the persistent browser tests. Calls on
   * the root itself always reach the new bucket.
   * `handle()` is what a page gets.
   */
  clearBucket(): void {
    this.stickHeld()
    this.clearFiles()
    this.bucket++
    this.use = Use.NONE
    this.broken = false
  }

  private stickHeld(): void {
    for (const file of this.files.values()) if (file.holder) file.isStuck = true
    for (const directory of this.directories.values()) directory.stickHeld()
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

  /** Whether a call through a handle from before a clear has broken the origin, see `BREAKING`. */
  get originBroken(): boolean {
    return this.root.broken
  }

  /** What `getDirectory()` answers `client` now: a handle on the root that a clear makes stale. */
  handle(client?: OpfsClient): FakeOpfsDirectory {
    if (this.root.use === Use.NONE) this.root.use = Use.ASKED
    const handle = this.root.view(client)
    handle.bucket = this.root.bucket
    handle.restarts = this.root.restarts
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

  /** Whether this is a handle from before a clear. */
  private get isStale(): boolean {
    return this !== this.root && this.bucket !== this.root.bucket
  }

  /** A call through this handle on `name`. */
  private reach(name: string, call: Call): void {
    this.requireAlive()
    if (this.isStale) throw this.miss(name, call)
    this.root.use = Use.USED
  }

  /** What a call through a handle from before a clear does to the origin, and the error it meets. */
  private miss(name: string, call: Call): DOMException {
    const { root } = this
    root.broken ||= BREAKING[root.use].includes(call)
    if (root.use === Use.USED) root.clearFiles()
    const isListed = call === Call.LIST && this.prefix === "" && root.use === Use.USED
    const isMade = call === Call.CREATE && root.use !== Use.NONE
    return isListed || isMade ? brokenOriginError() : notFound(name)
  }

  /** Fail if the browser has ended this handle. */
  private requireAlive(): void {
    if (this.outlived) throw invalidHandleError()
    if (this !== this.root && this.severed(this.bucket)) throw severedError()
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

  async isSameEntry(other: unknown): Promise<boolean> {
    if (this.outlived) throw invalidHandleError()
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
    this.root.use = Use.USED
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
    this.reach(name, options?.create ? Call.CREATE : Call.LOOK)
    this.requireAttached()
    if (options?.create && this.root.broken) throw brokenOriginError()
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
    this.reach(name, options?.create ? Call.CREATE : Call.LOOK)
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
        this.requireAlive()
        // This comes first, also through a handle from before a clear.
        if (opened.holder || opened.isStuck) {
          const refused = this.refusal(name, path)
          throw this.hooks.contentionError?.(name) ?? refused
        }
        this.reach(name, Call.OPEN)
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
    this.reach(name, Call.REMOVE)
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
   * If that page has only asked for the root, Chromium lists nothing, without an error, and the origin is broken.
   */
  async *values(): AsyncIterableIterator<OpfsEntry> {
    this.hooks.onList?.(this.prefix)
    this.requireAlive()
    if (this.isStale && this.prefix === "" && this.root.use === Use.ASKED) {
      this.root.broken = true
      return
    }
    this.reach(this.prefix, Call.LIST)
    if (this.root.broken) throw brokenOriginError()
    for (const name of this.directories.keys()) {
      yield { name, kind: "directory" }
    }
    for (const name of this.files.keys()) {
      yield { name, kind: "file" }
    }
  }
}
