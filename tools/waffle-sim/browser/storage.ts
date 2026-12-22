import type { ActorHost, ActorWork } from "../host.ts"
import type { FakeSyncAccessHandle, OpfsClient } from "../origin/opfs-handles.ts"
import type { FakeOpfsDirectory } from "../origin/opfs.ts"

/** What a client asks of its files. */
export const StorageCall = {
  ROOT: "root",
  PERSISTED: "persisted",
  DIRECTORY: "directory",
  FILE: "file",
  LIST: "list",
  REMOVE: "remove",
  COMPARE: "compare",
  SNAPSHOT: "snapshot",
  READ_SNAPSHOT: "read-snapshot",
  OPEN: "open",
  // Through a sync access handle. The client waits for these in the middle of its own code.
  SIZE: "size",
  READ: "read",
  WRITE: "write",
  TRUNCATE: "truncate",
  FLUSH: "flush",
  CLOSE: "close",
} as const
export type StorageCall = (typeof StorageCall)[keyof typeof StorageCall]

export interface StorageStep {
  /** The client's name, such as `io#2`. */
  readonly client: string
  readonly call: StorageCall
  /** From the root of the site's files. */
  readonly path: string
  /** Whether the call makes what it does not find. */
  readonly creates?: boolean
  /** Where a read or a write starts, or the size a truncation sets. */
  readonly at?: number
  readonly length?: number
}

/** What becomes of a step, when it does not simply happen. */
export const StepFate = {
  /** It fails with `error`, and nothing changes. */
  FAIL: "fail",
  /**
   * Only for a write or a truncation. A write leaves `kept` bytes in the file and answers so, and
   * a truncation changes nothing and does not say it, as in Firefox when there is no more room.
   */
  SHORT: "short",
  /**
   * The client dies while it waits. The step happens first, unless it is a write of which only
   * `kept` bytes reach the file.
   */
  DIE: "die",
} as const
export type StepFate =
  | { readonly kind: typeof StepFate.FAIL; readonly error: DOMException }
  | { readonly kind: typeof StepFate.SHORT; readonly kept: number }
  | { readonly kind: typeof StepFate.DIE; readonly kept?: number }

/** A suite's view of the site's files. */
export interface StorageWatch {
  /** A client asks for `step`. One that it does not wait for in place happens in a later event. */
  asked?(step: StorageStep): void
  /** `step` is about to happen. */
  fate?(step: StorageStep): StepFate | undefined
}

/** What a client's storage needs from the browser. */
export interface StorageHost {
  readonly actor: ActorHost
  readonly files: OpfsClient
  readonly root: FakeOpfsDirectory
  readonly watch: StorageWatch
  /** Do work of the browser's own. It outlives the client. */
  perform(work: ActorWork): void
  /** The client's thread ends here and now. */
  die(): void
  /** A step finished after its client was gone, and may have left it holding a file. */
  orphaned(): void
}

type DirectoryOptions = { readonly create?: boolean; readonly recursive?: boolean }
type FileHandle = Awaited<ReturnType<FakeOpfsDirectory["getFileHandle"]>>
type StepOf = Omit<StorageStep, "client">

function join(directory: string, name: string): string {
  return directory ? `${directory}/${name}` : name
}

/**
 * One client's `navigator.storage`. A call reaches the site's files in an event of the browser, in
 * the order all clients made theirs, and its answer reaches the client in another. Calls through a
 * sync access handle happen at once, as the client's thread waits for them.
 */
export class ClientStorage {
  /** The model's object behind each handle given out, for `isSameEntry`. */
  private readonly inner = new WeakMap<object, object>()

  constructor(private readonly host: StorageHost) {}

  /** The members of `navigator.storage`. */
  readonly manager = {
    getDirectory: (): Promise<object> =>
      this.call({ call: StorageCall.ROOT, path: "" }, () =>
        Promise.resolve(this.host.root.handle(this.host.files)),
      ).then((root) => this.directory(root, "")),
    persisted: (): Promise<boolean> =>
      this.call({ call: StorageCall.PERSISTED, path: "" }, () => Promise.resolve(false)),
  }

  private directory(inner: FakeOpfsDirectory, path: string): object {
    const { DIRECTORY, FILE, REMOVE, LIST } = StorageCall
    const handle = {
      kind: inner.kind,
      name: path.slice(path.lastIndexOf("/") + 1),
      isSameEntry: (other: object) => this.compare(inner, other, path),
      getDirectoryHandle: async (name: string, options?: DirectoryOptions) => {
        const step = { call: DIRECTORY, path: join(path, name), creates: options?.create === true }
        const found = await this.call(step, () => inner.getDirectoryHandle(name, options))
        return this.directory(found, step.path)
      },
      getFileHandle: async (name: string, options?: DirectoryOptions) => {
        const step = { call: FILE, path: join(path, name), creates: options?.create === true }
        const found = await this.call(step, () => inner.getFileHandle(name, options))
        return this.file(found, step.path)
      },
      removeEntry: (name: string, options?: DirectoryOptions) =>
        this.call({ call: REMOVE, path: join(path, name) }, () => inner.removeEntry(name, options)),
      values: () => this.entries(() => this.call({ call: LIST, path }, () => listing(inner))),
    }
    this.inner.set(handle, inner)
    return handle
  }

  private file(inner: FileHandle, path: string): object {
    const { SNAPSHOT, READ_SNAPSHOT, OPEN } = StorageCall
    const handle = {
      kind: inner.kind,
      name: path.slice(path.lastIndexOf("/") + 1),
      isSameEntry: (other: object) => this.compare(inner, other, path),
      getFile: async () => {
        const snapshot = await this.call({ call: SNAPSHOT, path }, () => inner.getFile())
        return {
          size: snapshot.size,
          arrayBuffer: () => this.call({ call: READ_SNAPSHOT, path }, () => snapshot.arrayBuffer()),
        }
      },
      createSyncAccessHandle: async () => {
        const opened = await this.call({ call: OPEN, path }, () => inner.createSyncAccessHandle())
        return this.syncHandle(opened, path)
      },
    }
    this.inner.set(handle, inner)
    return handle
  }

  private syncHandle(inner: FakeSyncAccessHandle, path: string): FakeSyncAccessHandle {
    const { SIZE, READ, WRITE, TRUNCATE, FLUSH, CLOSE } = StorageCall
    return {
      getSize: () => this.now({ call: SIZE, path }, () => inner.getSize()),
      read: (into, options) => {
        const step = { call: READ, path, at: options?.at ?? 0, length: into.byteLength }
        return this.now(step, () => inner.read(into, options))
      },
      write: (bytes, options) => {
        const step = { call: WRITE, path, at: options?.at ?? 0, length: bytes.byteLength }
        return this.now(step, (kept) => inner.write(bytes.subarray(0, kept), options))
      },
      truncate: (size) =>
        this.now({ call: TRUNCATE, path, at: size }, (kept) => {
          if (kept === undefined) inner.truncate(size)
        }),
      flush: () => this.now({ call: FLUSH, path }, () => inner.flush()),
      close: () => this.now({ call: CLOSE, path }, () => inner.close()),
    }
  }

  private compare(inner: object, other: object, path: string): Promise<boolean> {
    const model = inner as { isSameEntry(other: unknown): Promise<boolean> }
    return this.call({ call: StorageCall.COMPARE, path }, () =>
      model.isSameEntry(this.inner.get(other) ?? other),
    )
  }

  private async *entries<T>(list: () => Promise<readonly T[]>): AsyncGenerator<T> {
    yield* await list()
  }

  /** A call the client waits for in place. */
  private now<T>(asked: StepOf, effect: (kept?: number) => T): T {
    const { actor, watch } = this.host
    actor.enter(`FileSystemSyncAccessHandle.${asked.call}`)
    const step = { client: actor.name, ...asked }
    watch.asked?.(step)
    const fate = watch.fate?.(step)
    if (fate?.kind === StepFate.FAIL) throw fate.error
    const result = effect(fate?.kept)
    if (fate?.kind !== StepFate.DIE) return result
    this.host.die()
    // Throws: the client's code must not go on.
    actor.enter(`FileSystemSyncAccessHandle.${asked.call}`)
    return result
  }

  private call<T>(asked: StepOf, effect: () => Promise<T>): Promise<T> {
    const { actor, watch } = this.host
    actor.enter(`storage ${asked.call}`)
    const step = { client: actor.name, ...asked }
    watch.asked?.(step)
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    this.host.perform({
      kind: "storage",
      queue: "storage",
      detail: step,
      delay: actor.transit(),
      run: () => {
        void this.take(step, effect).then(
          (value) => this.answer(step, () => resolve(value)),
          (error: unknown) => this.answer(step, () => reject(error)),
        )
      },
    })
    return promise
  }

  /** The call reaches the files, whether or not its client still lives. */
  private async take<T>(step: StorageStep, effect: () => Promise<T>): Promise<T> {
    const fate = this.host.watch.fate?.(step)
    if (fate?.kind === StepFate.FAIL) throw fate.error
    try {
      return await effect()
    } finally {
      if (fate) this.host.die()
    }
  }

  private answer({ call, path }: StorageStep, settle: () => void): void {
    const { actor } = this.host
    if (!actor.alive) return this.host.orphaned()
    actor.post({
      kind: "storage-reply",
      queue: `storage:${actor.name}`,
      detail: path ? `${call} ${path}` : call,
      delay: actor.transit(),
      run: settle,
    })
  }
}

function listing(directory: FakeOpfsDirectory) {
  return Array.fromAsync(directory.values())
}
