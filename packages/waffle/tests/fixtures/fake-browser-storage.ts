/**
 * In-realm stand-ins for the browser storage a workspace needs: OPFS (directories, files, and
 * exclusive SyncAccessHandles), Web Locks (with `ifAvailable` and abortable waits), and an in-realm
 * `waffle-opfs-io` Worker interceptor. Records native BroadcastChannel subscriptions and closes
 * any left at teardown.
 */
import { FakeLocks } from "../../../../tools/waffle-sim/origin/locks.ts"
import type { FakeOpfsHooks } from "../../../../tools/waffle-sim/origin/opfs-handles.ts"
import type { FakeOpfsDirectory } from "../../../../tools/waffle-sim/origin/opfs.ts"
import { replaceNativeProperty } from "./native-property.ts"
import { sharedOpfsRoot, TestOpfsWorker } from "./opfs-worker.js"
import { DISKFS_OPFS_ROOT } from "../../vfs/diskfs/opfs-layout.js"
import { CHILD_LIMIT_MS } from "../subprocess-caps.ts"

const OPFS_IO_WORKER_NAME = "waffle-opfs-io"
/** How `retire()` names a `navigator.storage.getDirectory()` call that has no answer yet. */
export const ROOT_LOOKUP = "OPFS root lookup"

const ignore = (): void => {}

function observeChannels() {
  const channels = new Map<string, Set<BroadcastChannel>>()
  const prototype = BroadcastChannel.prototype
  const { addEventListener, close } = prototype
  const restoreAdd = replaceNativeProperty(prototype, "addEventListener", {
    writable: true,
    value: function (
      this: BroadcastChannel,
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) {
      addEventListener.call(this, type, listener, options)
      if (type !== "message") return
      const peers = channels.get(this.name) ?? new Set()
      peers.add(this)
      channels.set(this.name, peers)
    },
  })
  prototype.close = function (this: BroadcastChannel) {
    close.call(this)
    channels.get(this.name)?.delete(this)
  }
  return {
    channels,
    restore() {
      restoreAdd()
      prototype.close = close
      for (const peers of channels.values()) for (const peer of peers) close.call(peer)
    },
  }
}

const globals = ["navigator", "Worker"] as const

function install(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}

export interface FakeBrowserStorage {
  readonly opfs: FakeOpfsDirectory
  readonly locks: FakeLocks
  readonly hooks: FakeOpfsHooks
  /** Paths opened via `createSyncAccessHandle()` on the fake OPFS root (e.g. `waffle-disks/<id>/meta`). */
  readonly openedSyncHandles: string[]
  /** Paths read via `getFile()` on the fake OPFS root (e.g. `waffle-workspace-catalog/slot-0.bin`). */
  readonly readFiles: string[]
  /** `TestOpfsWorker` instances created when `new Worker(..., { name: "waffle-opfs-io" })` runs. */
  readonly opfsWorkers: TestOpfsWorker[]
  /** Open BroadcastChannels with a message subscription, by name. */
  readonly channels: ReadonlyMap<string, ReadonlySet<unknown>>
  setPersisted(persisted: boolean | undefined): void
  setGetDirectory(fn: (() => Promise<FakeOpfsDirectory>) | undefined): void
  /** Put the real globals back at once. Work still running on this storage meets what comes next. */
  restore(): void
  /**
   * Wait for the page's background work, then `restore()`. `list()` and `create()` start removals
   * and draft sweeps nobody awaits, and each holds its workspace's lock until it is done. The
   * page's one `OpfsIoHost` outlives this storage and its locks, so a sweep cut off from them would
   * leave its catalog permit charged to the next test's first call, which then fails `EBUSY`.
   * `create()` first reads the catalog under no lock, so this waits for root lookups too: cut off
   * there, its sweep would delete drafts in the next test's storage. Every other call on the fake
   * OPFS settles in the turn it was made. `onWait` hears what each wait is for: lock names and
   * `ROOT_LOOKUP`. Rejects when the work never ends.
   */
  retire(onWait?: (work: readonly string[]) => void): Promise<void>
}

/**
 * Install storage that already holds the `waffle-disks` directory, as a site from before storage
 * roots had a suffix does, so tests can name paths. `empty` leaves it out, as a new site does.
 */
export function installFakeBrowserStorage({ empty = false } = {}): FakeBrowserStorage {
  const saved = new Map(
    Array.from(globals, (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  )
  const openedSyncHandles: string[] = []
  const readFiles: string[] = []
  const opfsWorkers: TestOpfsWorker[] = []
  const hooks: FakeOpfsHooks = {}
  const opfs = sharedOpfsRoot({
    read: (name) => hooks.read?.(name),
    failsRead: (name, length) => hooks.failsRead?.(name, length) ?? false,
    write: (name) => hooks.write?.(name),
    writesNothing: (name) => hooks.writesNothing?.(name) ?? false,
    truncate: (name, size) => hooks.truncate?.(name, size),
    flush: (name) => hooks.flush?.(name),
    close: (name) => hooks.close?.(name),
    onGetDirectory: (path, create) => hooks.onGetDirectory?.(path, create),
    onGetFile: (path, create) => hooks.onGetFile?.(path, create),
    onReadFile: (path) => {
      readFiles.push(path)
      hooks.onReadFile?.(path)
    },
    onOpenSyncAccessHandle: (path) => {
      openedSyncHandles.push(path)
      return hooks.onOpenSyncAccessHandle?.(path)
    },
    onSyncHandleOpened: (path) => hooks.onSyncHandleOpened?.(path),
    onHeld: (path) => hooks.onHeld?.(path),
    contentionError: (name) => hooks.contentionError?.(name),
    onRemoveEntry: (path) => hooks.onRemoveEntry?.(path),
    onList: (path) => hooks.onList?.(path),
  })
  if (!empty) opfs.addDirectory(DISKFS_OPFS_ROOT)
  const locks = new FakeLocks()
  const { channels, restore: restoreChannels } = observeChannels()

  let persistedValue: boolean | undefined
  let getDirectoryOverride: (() => Promise<FakeOpfsDirectory>) | undefined

  /** Each settles once a root lookup has its answer. */
  const lookups = new Set<Promise<void>>()
  const getDirectory = (): Promise<FakeOpfsDirectory> => {
    const lookup = getDirectoryOverride?.() ?? Promise.resolve(opfs.handle())
    const answered = lookup.then(ignore, ignore)
    lookups.add(answered)
    void answered.then(() => lookups.delete(answered))
    return lookup
  }

  const refreshNavigator = (): void => {
    const storage: Record<string, unknown> = { getDirectory }
    if (persistedValue !== undefined) {
      const value = persistedValue
      storage["persisted"] = async () => value
    }
    install("navigator", { locks, storage })
  }

  const OriginalWorker = globalThis.Worker
  class FakeOpfsRoutingWorker {
    constructor(url: URL | string, options?: WorkerOptions) {
      if (options?.name === OPFS_IO_WORKER_NAME) {
        const worker = new TestOpfsWorker()
        opfsWorkers.push(worker)
        return worker.asWorker()
      }
      if (!OriginalWorker) {
        throw new Error(`Unexpected Worker construction for ${String(url)}`)
      }
      return new OriginalWorker(url, options)
    }
  }
  install("Worker", FakeOpfsRoutingWorker)
  refreshNavigator()

  const restore = (): void => {
    restoreChannels()
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }

  const running = () =>
    locks
      .heldNames()
      .map((name) => ({ name, done: locks.whenFree(name) }))
      .concat(Array.from(lookups, (done) => ({ name: ROOT_LOOKUP, done })))

  /** Resolves once nothing runs on this storage and a turn of the event loop has started nothing. */
  const quiet = async (onWait: (work: readonly string[]) => void): Promise<void> => {
    do {
      const work = running()
      if (work.length > 0) onWait(work.map(({ name }) => name))
      await Promise.all(work.map(({ done }) => done))
      await new Promise((resolve) => setTimeout(resolve, 0))
    } while (running().length > 0)
  }

  return {
    opfs,
    locks,
    hooks,
    openedSyncHandles,
    readFiles,
    opfsWorkers,
    channels,
    setPersisted(persisted) {
      persistedValue = persisted
      refreshNavigator()
    },
    setGetDirectory(fn) {
      getDirectoryOverride = fn
    },
    restore,
    async retire(onWait = ignore) {
      const expired = Promise.withResolvers<void>()
      const timer = setTimeout(() => {
        const names = running().map(({ name }) => name)
        expired.reject(new Error(`Work outlived its test: ${names.join(", ")}`))
      }, CHILD_LIMIT_MS)
      try {
        await Promise.race([quiet(onWait), expired.promise])
      } finally {
        clearTimeout(timer)
        restore()
      }
    },
  }
}
