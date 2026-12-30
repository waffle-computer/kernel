/** Erases a volume that nobody can open any more, in a disk Worker that does nothing else. */
import type { RuntimeOptions } from "../../../../runtime.ts"
import { watchSign } from "../../../../store/disk/disk-watch.ts"
import { newPageLife } from "../../../../store/disk/page-life.ts"
import { FIRST_LOOK_MS, type Sign } from "../../../../store/disk/site-sign.ts"
import { KeptLock } from "../../../../store/disk/web-locks.ts"
import { within } from "../../../../store/patience.ts"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { OPFS_VFS, VfsError, VfsErrorCode } from "../../../../vfs/runtime-error.ts"
import { fileNameOf, HANDOFF_MS } from "../../api/life/options.ts"
import { oneInEach, pathsOf } from "../../../late/start-names.ts"
import { errorOf } from "../../disk-errors.ts"
import type { EraseSetup } from "../../disk-messages.ts"
import { OtherLocks } from "../../needs-reload.ts"
import { programRows } from "../../program-rows.ts"
import { siteCleared } from "../../site-cleared.ts"
import { loading } from "../../runtime-files.ts"
import { sourcesOf } from "../../sources.ts"
import { startOwnDisk } from "../../start-own.ts"

/** See `ImagesApi`. */
export async function eraseCorrupt(
  name: string,
  { files, workers }: Pick<RuntimeOptions, "files" | "workers"> = {},
): Promise<void> {
  const file = fileNameOf(name)
  const { disk: source, manifest } = sourcesOf(files, workers)
  if (!hasVolumes()) throw new VfsErrnoError(Errno.ENOTSUP, "This page has no OPFS volumes")
  // Damage in a folder that this page puts nothing into doesn't stop its starts.
  const rows = await loading((load) => programRows(load, manifest))
  const pageLock = new KeptLock(navigator.locks, newPageLife())
  const setup: EraseSetup = {
    erase: true,
    name: file,
    life: pageLock.name,
    pageLock: pageLock.name,
    handoffTimeoutMs: HANDOFF_MS,
    programs: oneInEach(rows.flatMap(pathsOf)),
  }
  const isOver = new AbortController()
  const cleared = new AbortController()
  const onCleared = (): void => cleared.abort(errorOf(siteCleared()))
  try {
    // Before the Worker has the file open, or a clear could come before this page's first look, and nobody would notice it. Without
    // databases there is no such sign, and the disk Worker goes on without it too.
    const worker = Promise.withResolvers<Sign>()
    const watching = watchSign(
      { doubt: () => {}, onCleared },
      isOver.signal,
      undefined,
      worker.promise,
    )
    await Promise.all([pageLock.held, within(FIRST_LOOK_MS, watching)])
    // The browser may have taken the lock away and the page asked for it again meanwhile.
    await pageLock.held
    const disk = await startOwnDisk(setup, pageLock, {
      source,
      signal: cleared.signal,
      onGoAhead: worker.resolve,
    })
    await disk.end()
  } catch (error) {
    if (!(error instanceof OtherLocks)) throw error
    throw new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, error.message)
  } finally {
    isOver.abort()
    pageLock.release()
  }
}
/** Types say that a page has all of this. */
const hasVolumes = (): boolean =>
  "Worker" in globalThis &&
  globalThis.navigator?.locks !== undefined &&
  navigator.storage?.getDirectory !== undefined
