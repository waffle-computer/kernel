import { SharedFilesystem } from "../../browser/shared-fs.js"
import type {
  SharedFilesystemOptions,
  SharedFilesystemState,
} from "../../browser/shared-fs-state.js"
import { DISKFS_OPFS_META, DISKFS_OPFS_ROOT } from "../../vfs/diskfs/opfs-layout.js"
import type { RuntimeStartupObserver } from "../../vfs/runtime-bridge.js"
import type { OwnerLoss } from "../../vfs/runtime-error.js"
import type { FakeBrowserStorage } from "./fake-browser-storage.js"
import { testOpfsWorker } from "./opfs-worker.js"
import { kernelWorkerClass } from "./runtime-kernel-worker.js"

const Kernel = kernelWorkerClass()
/** How long a lost volume may take to let its lock go, and how often a test looks. */
const LOCK_WAIT_MS = 10_000
const LOCK_POLL_MS = 10

export interface OpenVolume {
  readonly fs: SharedFilesystem
  /** Every ownership loss the filesystem reported, in order. */
  readonly losses: OwnerLoss[]
  /** Post `data` to the page as the filesystem's kernel Worker does. */
  readonly deliver: (data: unknown) => void
}

/** An OPFS filesystem named `name` on fake browser storage; `cleanup` disposes it. */
export function openOpfsVolume(
  cleanup: (() => unknown)[],
  name: string,
  workspaceOwnership?: SharedFilesystemOptions["workspaceOwnership"],
  onStartupStage?: RuntimeStartupObserver,
): OpenVolume {
  const kernel = new Kernel()
  const fs = new SharedFilesystem(
    {
      worker: () => kernel as unknown as Worker,
      opfsIo: testOpfsWorker,
      storage: "opfs",
      name,
      ...(workspaceOwnership ? { workspaceOwnership } : {}),
    },
    onStartupStage,
  )
  const losses: OwnerLoss[] = []
  fs.onOwnershipLost = (loss) => losses.push(loss)
  cleanup.push(() => fs.dispose())
  return { fs, losses, deliver: (data) => kernel.deliver(data) }
}

/**
 * Lose a volume's storage while it opens: its `meta` is gone by the time it is read back. `dir`
 * names the one volume to lose; without it every volume is lost.
 */
export function loseAtStartup(storage: FakeBrowserStorage, lost?: () => void, dir = ""): void {
  storage.hooks.onReadFile = (path) => {
    if (!path.startsWith(`${DISKFS_OPFS_ROOT}/${dir}`)) return
    if (!path.endsWith(`/${DISKFS_OPFS_META}`)) return
    // Lose the mounted volume, after the presence check and the first sync open.
    if (!storage.openedSyncHandles.includes(path)) return
    lost?.()
    throw new DOMException("A requested file could not be found", "NotFoundError")
  }
}

/** Resolves with the filesystem's state once it has failed. */
export function failedState(fs: SharedFilesystem): Promise<SharedFilesystemState> {
  if (fs.state.status === "failed") return Promise.resolve(fs.state)
  const seen = Promise.withResolvers<SharedFilesystemState>()
  fs.onStateChange = (state) => {
    if (state.status === "failed") seen.resolve(state)
  }
  return seen.promise
}

/** Resolves once nothing holds the Web Lock `name`; a hang cap fails it after `LOCK_WAIT_MS`. */
export async function lockReleased(storage: FakeBrowserStorage, name: string): Promise<void> {
  const deadline = performance.now() + LOCK_WAIT_MS
  while (storage.locks.held(name)) {
    if (performance.now() > deadline) throw new Error(`${name} is still held`)
    await Bun.sleep(LOCK_POLL_MS)
  }
}
