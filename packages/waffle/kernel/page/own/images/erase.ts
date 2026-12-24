/** Erases a volume that nobody can open any more, in a disk Worker that does nothing else. */
import type { RuntimeOptions } from "../../../../runtime.ts"
import { KeptLock } from "../../../../store/disk/web-locks.ts"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { OPFS_VFS, VfsError, VfsErrorCode } from "../../../../vfs/runtime-error.ts"
import { fileNameOf, HANDOFF_MS } from "../../api/life/options.ts"
import type { EraseSetup } from "../../disk-messages.ts"
import { NeedsReload } from "../../needs-reload.ts"
import { startOwnDisk } from "../../start-own.ts"

/** See `ImagesApi`. */
export async function eraseCorrupt(
  name: string,
  { workers }: Pick<RuntimeOptions, "workers"> = {},
): Promise<void> {
  const file = fileNameOf(name)
  if (!hasVolumes()) throw new VfsErrnoError(Errno.ENOTSUP, "This page has no OPFS volumes")
  const pageLock = new KeptLock(navigator.locks, `page-${crypto.randomUUID()}`)
  const setup: EraseSetup = {
    erase: true,
    name: file,
    life: pageLock.name,
    pageLock: pageLock.name,
    handoffTimeoutMs: HANDOFF_MS,
  }
  try {
    await pageLock.held
    const disk = await startOwnDisk(setup, pageLock, { sources: workers })
    await disk.end()
  } catch (error) {
    if (!(error instanceof NeedsReload)) throw error
    throw new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, error.message)
  } finally {
    pageLock.release()
  }
}
/** Types say that a page has all of this. */
const hasVolumes = (): boolean =>
  "Worker" in globalThis &&
  globalThis.navigator?.locks !== undefined &&
  navigator.storage?.getDirectory !== undefined
