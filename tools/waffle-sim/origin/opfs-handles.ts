import { OriginTaskKind, type OriginTasks } from "./tasks.ts"

/** A file's bytes, and the sync access handle that holds it, if one does. */
export interface FakeFile {
  bytes: Uint8Array
  holder?: SyncHandle
  /** A handle had it when the site's data went. For whoever found it before that, Chromium never frees it. */
  isStuck?: boolean
}

export interface FakeOpfsHooks {
  /**
   * The client whose code runs now, for clients that share one realm and so one root handle. A
   * client with a root handle of its own, from `handle(client)`, does not need it.
   */
  client?(): OpfsClient | undefined
  /** Runs before a sync handle reads `name` or its size; a throw fails the read. */
  read?(name: string): void
  /**
   * Whether the device fails this read of `length` bytes of `name`. The read then throws nothing:
   * it answers a count that no read can have and leaves the buffer as it was, as Firefox's does. A
   * number is how many bytes it copies and answers before it fails, which the File System standard
   * allows. A throw fails it as other browsers do, and unlike one from `read`, leaves the size to be
   * asked for.
   */
  failsRead?(name: string, length: number): boolean | number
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
  /** An open or a removal is refused because a handle still holds the file at `path`. */
  onHeld?(path: string): void
  /** The error a second handle on a held file meets, as an engine other than Chromium raises it. */
  contentionError?(name: string): DOMException | undefined
  onRemoveEntry?(path: string): void
  /** A listing of the directory at `path` starts. */
  onList?(path: string): void
}

/** The browser frees one file that a stopped client held. It knows only the handle it was for. */
export interface HandleUnlock {
  readonly path: string
  free(): void
}

/** One client of the origin's files, such as an I/O Worker, and the sync handles it has open. */
export class OpfsClient {
  private readonly handles = new Set<SyncHandle>()

  constructor(readonly name: string) {}

  adopt(handle: SyncHandle): void {
    this.handles.add(handle)
  }

  /** Firefox tells a live Worker to close every handle when it clears the site. */
  closeAll(): void {
    for (const handle of this.handles) handle.close()
  }

  /** A handle closed itself: the client no longer holds it. */
  forget(handle: SyncHandle): void {
    this.handles.delete(handle)
  }

  /** Whether the client still holds a handle it never closed. */
  get holding(): boolean {
    return this.handles.size > 0
  }

  /**
   * The client's thread ended without closing its handles. Each file stays held until the browser
   * frees it, which each result stands for: Firefox does so after it reports the Worker gone.
   */
  stop(): HandleUnlock[] {
    const unlocks = Array.from(this.handles, (handle) => handle.abandon())
    this.handles.clear()
    return unlocks
  }

  /** The client's thread ended, and the browser frees each of its files in a later task. */
  exit(tasks: OriginTasks): void {
    for (const unlock of this.stop())
      tasks.post(this.name, () => unlock.free(), OriginTaskKind.Unlock)
  }
}

/** What `createSyncAccessHandle()` answers: the parts of the real handle the models have. */
export type FakeSyncAccessHandle = Pick<
  SyncHandle,
  "getSize" | "read" | "write" | "truncate" | "flush" | "close"
>

interface OpenedFile {
  readonly file: FakeFile
  readonly path: string
  readonly hooks: FakeOpfsHooks
  readonly client: OpfsClient | undefined
  /** Throws when the browser closed the handle itself. */
  requireOpen(): void
}

/** What Firefox 159 answered for 4,096 bytes when the device failed the read. Not documented. */
const FAILED_COUNT = 32_631

/** An exclusive `FileSystemSyncAccessHandle`. */
export class SyncHandle {
  private closed = false
  private readonly name: string

  constructor(private readonly opened: OpenedFile) {
    this.name = opened.path.slice(opened.path.lastIndexOf("/") + 1)
    opened.file.holder = this
    opened.client?.adopt(this)
  }

  private requireOpen(): void {
    if (this.closed) throw new DOMException("AccessHandle is closed", "InvalidStateError")
    this.opened.requireOpen()
  }

  getSize(): number {
    this.requireOpen()
    this.opened.hooks.read?.(this.name)
    return this.opened.file.bytes.byteLength
  }

  read(into: Uint8Array, options?: { readonly at?: number }): number {
    const { file, hooks } = this.opened
    this.requireOpen()
    hooks.read?.(this.name)
    const failed = hooks.failsRead?.(this.name, into.byteLength) ?? false
    if (failed === true) return FAILED_COUNT
    const at = options?.at ?? 0
    const wanted = failed === false ? into.byteLength : failed
    const count = Math.max(0, Math.min(wanted, file.bytes.byteLength - at))
    into.set(file.bytes.subarray(at, at + count))
    return count
  }

  write(bytes: Uint8Array, options?: { readonly at?: number }): number {
    const { file, hooks } = this.opened
    this.requireOpen()
    hooks.write?.(this.name)
    if (hooks.writesNothing?.(this.name)) return 0
    const at = options?.at ?? 0
    const end = Math.max(file.bytes.byteLength, at + bytes.byteLength)
    const next = new Uint8Array(end)
    next.set(file.bytes)
    next.set(bytes, at)
    file.bytes = next
    return bytes.byteLength
  }

  truncate(size: number): void {
    const { file, hooks } = this.opened
    this.requireOpen()
    hooks.truncate?.(this.name, size)
    const next = new Uint8Array(size)
    next.set(file.bytes.subarray(0, Math.min(size, file.bytes.byteLength)))
    file.bytes = next
  }

  flush(): void {
    this.requireOpen()
    this.opened.hooks.flush?.(this.name)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.free()
    this.opened.client?.forget(this)
    this.opened.hooks.close?.(this.name)
  }

  /** Its client is gone: nothing closes it, and the file waits for the browser to free it. */
  abandon(): HandleUnlock {
    this.closed = true
    return { path: this.opened.path, free: () => this.free() }
  }

  private free(): void {
    if (this.opened.file.holder === this) this.opened.file.holder = undefined
  }
}
