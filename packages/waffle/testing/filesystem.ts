/**
 * An in-process filesystem for consumer unit tests in Bun or Node: no browser, no Worker. It has the tables, the file store
 * and the page's calls of a real runtime, so roots, handles, watches, disposal and errno codes behave as on
 * `runtime.filesystem`. Nothing in the runtime imports this module.
 */
import { filesOf } from "../kernel/page/api/files.ts"
import { readLife } from "../kernel/page/api/life/options.ts"
import { live } from "../kernel/page/api/life/run.ts"
import { report } from "../kernel/page/own/callbacks.ts"
import type { RuntimeFilesystem } from "../kernel/page/types/files.ts"
import { rootedOf } from "../kernel/page/api/rooted.ts"
import { Errno, VfsErrnoError } from "../vfs/errno.ts"
import type { RuntimeOptions } from "../runtime.ts"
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

/** It is empty: no other file system begins in it. */
const NOTHING_ELSE: RuntimeOptions = { mounts: [{ at: "/", type: "tmpfs" }] }
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024
const SOME_DISK_BYTES = 8 * 1024 * 1024

type Calls = Pick<RuntimeFilesystem, "root" | "sync" | "reconcile">
interface Live extends Calls {
  readonly end: () => Promise<void>
}
/** It starts and ends as a runtime does, only without the Workers. */
async function start({ storage, maxBytes }: TestFilesystemOptions): Promise<Live> {
  const isOnDisk = storage === "disk"
  const most = maxBytes ?? (isOnDisk ? SOME_DISK_BYTES : DEFAULT_MAX_BYTES)
  const { page, api } = live({}, readLife(NOTHING_ELSE), {
    start: async (_options, _onError, { lastCalls }) => memoryMachine(isOnDisk, most, lastCalls),
    view: undefined,
    onError: report,
    leavePage: () => {},
  })
  const { sync } = filesOf(page)
  const { root, reconcile } = rootedOf(page)
  await page.started
  return { root, sync, reconcile, end: api.dispose }
}

/** Create an empty filesystem. Open roots with `root(path, options)`, as on `runtime.filesystem`. */
export async function createTestFilesystem(
  options: TestFilesystemOptions = {},
): Promise<TestFilesystem> {
  // The caller may keep the fixture after its end, but not the memory of all its files.
  let running: Live | undefined = await start(options)
  const calls = (): Live => {
    if (running) return running
    throw new VfsErrnoError(Errno.EBADF, "The filesystem is disposed")
  }
  const end = (): Promise<void> => {
    const last = calls()
    running = undefined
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
