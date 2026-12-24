/**
 * An in-process filesystem for consumer unit tests in Bun or Node: no browser, no Worker. It has the tables, the file store
 * and the page's calls of a real runtime, so roots, handles, watches, disposal and errno codes behave as on
 * `runtime.filesystem`. Nothing in the runtime imports this module.
 */
import { filesOf } from "../kernel/page/api/files.ts"
import type { Page, Started } from "../kernel/page/api/page.ts"
import type { RuntimeFilesystem } from "../kernel/page/types/files.ts"
import { rootedOf } from "../kernel/page/api/rooted.ts"
import { Ending } from "../kernel/page/own/ending.ts"
import { Notices } from "../kernel/page/own/notices.ts"
import { PageProcess } from "../kernel/page/own/process.ts"
import { PageStore } from "../kernel/page/own/store.ts"
import { Supplies } from "../kernel/page/own/supplies.ts"
import { Errno, VfsErrnoError } from "../vfs/errno.ts"
import { memoryMachine } from "./memory-machine.ts"

export interface TestFilesystemOptions {
  /**
   * `"memory"` (the default) keeps files as a runtime with `storage: "memory"` does. `"disk"` keeps them in the format of
   * saved workspaces, on a disk in memory, with receipts for durable changes and `reconcile`.
   */
  readonly storage?: "memory" | "disk"
  /** Byte budget for `storage: "memory"`, 64 MiB by default. A write past it fails with `ENOSPC`. */
  readonly maxBytes?: number
}

/** `root`, `sync` and `reconcile` as on `runtime.filesystem`, plus `dispose`. */
export interface TestFilesystem extends Pick<RuntimeFilesystem, "root" | "sync" | "reconcile"> {
  /**
   * Ends it as a runtime ends: calls that run finish, every handle it gave out is released, and later calls on any of them
   * fail with `EBADF`. Calling it again returns the same promise.
   */
  dispose(): Promise<void>
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024
const SOME_DISK_BYTES = 8 * 1024 * 1024

async function start({ storage, maxBytes }: TestFilesystemOptions): Promise<Started> {
  const isOnDisk = storage === "disk"
  const machine = memoryMachine(
    isOnDisk,
    maxBytes ?? (isOnDisk ? SOME_DISK_BYTES : DEFAULT_MAX_BYTES),
  )
  const { kernel, files, image } = machine
  const notices = new Notices(kernel.words)
  const process = await PageProcess.open(kernel, files, image, notices)
  return { ...machine, notices, process, store: new PageStore(files) }
}
async function stop({ process, notices, stop: stopDisk }: Started): Promise<void> {
  await process.stop()
  notices.stop()
  await stopDisk()
}

type Calls = Pick<RuntimeFilesystem, "root" | "sync" | "reconcile">
interface Live extends Calls {
  readonly end: () => Promise<void>
}
function liveOf(started: Started): Live {
  const ending = new Ending()
  const begun = Promise.resolve(started)
  const supplies = new Supplies()
  const page: Page = { options: {}, ending, started: begun, supplies, installed: begun }
  const { sync } = filesOf(page)
  const { root, reconcile } = rootedOf(page)
  const kill = (): Promise<void> => started.process.endPrograms()
  return { root, sync, reconcile, end: () => ending.end({ kill, save: () => stop(started) }) }
}

/** Create an empty filesystem. Open roots with `root(path, options)`, as on `runtime.filesystem`. */
export async function createTestFilesystem(
  options: TestFilesystemOptions = {},
): Promise<TestFilesystem> {
  // The caller may keep the fixture after its end, but not the memory of all its files.
  let live: Live | undefined = liveOf(await start(options))
  const calls = (): Live => {
    if (live) return live
    throw new VfsErrnoError(Errno.EBADF, "The filesystem is disposed")
  }
  const end = (): Promise<void> => {
    const last = calls()
    live = undefined
    return last.end()
  }
  let disposing: Promise<void> | undefined
  return {
    root: async (path, rootOptions) => calls().root(path, rootOptions),
    sync: async () => calls().sync(),
    reconcile: async (volume, operation) => calls().reconcile(volume, operation),
    dispose: () => (disposing ??= end()),
  }
}
