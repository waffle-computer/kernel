import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import { OpfsIoErrorCode } from "../vfs/diskfs/opfs-io-errors.js"
import { OpfsIoWorkerEngine, type OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  OpfsIoKind,
  opfsExtentFileName,
} from "../vfs/diskfs/opfs-layout.js"
import { MIN_RUNTIME_OPFS_HANDLES } from "../vfs/diskfs/opfs-messages.js"
import { domErrorName } from "../vfs/diskfs/storage-availability.js"
import { ClearStorageTypes } from "./page-runner/storage-worker.js"
import { opfsVolumeDirectory } from "./storage-allocation.js"
import { clearSiteData, freshPageOpfsError, within } from "./storage-runner-request.js"
import { holdOpfsFile } from "./storage-sync-hold.js"

const STEP_CAP_MS = 30_000
/** Outlasts the steps between the refusal and the retry, so the removal does try again. */
const WAIT_BUDGET_MS = 4 * STEP_CAP_MS
/** The extent the reclaim case removes while another handle holds its file. */
const HELD_EXTENT = 5

/** A removal to race with a clear: the file that holds it back, and how it starts and ends. */
interface WaitingRemoval {
  readonly held: string
  start(): Promise<unknown>
  /** Throws unless the removal ended as it must, given whether the storage was cleared. */
  verify(result: unknown, cleared: boolean): Promise<void>
  close(): Promise<void>
}

/** Holds back the answer to this Worker's first refused removal until `retry` is called. */
function holdFirstRefusal() {
  const prototype = FileSystemDirectoryHandle.prototype
  const native = prototype.removeEntry
  const refused = Promise.withResolvers<void>()
  const retry = Promise.withResolvers<void>()
  prototype.removeEntry = async function (name, options) {
    try {
      await native.call(this, name, options)
    } catch (error) {
      if (domErrorName(error) === "NoModificationAllowedError") {
        refused.resolve()
        await retry.promise
      }
      throw error
    }
  }
  return {
    refused: refused.promise,
    retry: () => retry.resolve(),
    stop: () => {
      retry.resolve()
      prototype.removeEntry = native
    },
  }
}

/**
 * Refuse `removal` with a held file, then free the file and clear every storage type before the
 * removal tries again. In Chromium a removal that is not refused, through a handle from before the
 * clear, breaks the site's OPFS until the browser restarts, so a page opened afterwards must still
 * be able to use it. While the file is held the removal is refused and breaks nothing, so it must
 * be free before the clear. Engines whose runner cannot clear check that the removal just waits
 * the handle out.
 */
async function clearWhileWaiting(volume: string, removal: WaitingRemoval): Promise<void> {
  const release = await within(holdOpfsFile(volume, removal.held), STEP_CAP_MS, "Holding the file")
  const refusal = holdFirstRefusal()
  try {
    const removed = removal.start()
    // Reported below; a failure before then must not count as unhandled.
    removed.catch(() => {})
    await within(refusal.refused, STEP_CAP_MS, "The removal's first refusal")
    await release()
    const cleared = await clearSiteData(ClearStorageTypes.All)
    refusal.retry()
    const result = await within(removed, STEP_CAP_MS, "The removal")
    const broken = cleared ? await freshPageOpfsError(DISKFS_OPFS_ROOT) : undefined
    if (broken !== undefined) throw new Error(`The removal broke the site's OPFS: ${broken}`)
    await within(removal.verify(result, cleared), STEP_CAP_MS, "Checking the removal")
    // Only after a pass: closing a handle in a broken OPFS can block this Worker for good, past
    // every limit above, and would hide the failure. The handles then go with the Worker.
    await within(removal.close(), STEP_CAP_MS, "Closing the volume")
  } finally {
    refusal.stop()
    await release()
  }
}

async function createVolumeFile(volume: string, file: string): Promise<void> {
  const root = await navigator.storage.getDirectory()
  const disks = await root.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
  const dir = await disks.getDirectoryHandle(volume, { create: true })
  await dir.getFileHandle(file, { create: true })
}

export async function clearWhileVolumeRemovalWaits(
  volume: string,
  remove: (volume: string, handoffMs: number) => Promise<void>,
): Promise<void> {
  await within(createVolumeFile(volume, DISKFS_OPFS_META), STEP_CAP_MS, "Creating the volume")
  await clearWhileWaiting(volume, {
    held: DISKFS_OPFS_META,
    start: () => remove(volume, WAIT_BUDGET_MS),
    async verify() {
      if (await opfsVolumeDirectory(volume)) throw new Error("The removal left the volume")
    },
    close: async () => {},
  })
}

export async function clearWhileExtentReclaimWaits(volume: string): Promise<void> {
  const engine = new OpfsIoWorkerEngine()
  let id = 0
  const request = async (body: Record<string, unknown>) =>
    (await engine.handle({ id: ++id, incarnation: 1, ...body } as OpfsIoRequest)).response
  const opening = request({
    kind: OpfsIoKind.OPEN,
    dirName: volume,
    create: true,
    readOnly: false,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES,
    handoffMs: WAIT_BUDGET_MS,
    openToken: new Uint8Array(OPEN_INTENT_BYTES).fill(1).buffer,
  })
  const opened = await within(opening, STEP_CAP_MS, "Opening the volume")
  if (!opened.ok) throw new Error(`The volume did not open: ${JSON.stringify(opened)}`)
  const held = opfsExtentFileName(HELD_EXTENT)
  await within(createVolumeFile(volume, held), STEP_CAP_MS, "Creating the extent")
  await clearWhileWaiting(volume, {
    held,
    start: () => request({ kind: OpfsIoKind.RECLAIM_EXTENT, extent: HELD_EXTENT }),
    async verify(result, cleared) {
      const answer = result as { readonly ok: boolean; readonly code?: string }
      const expected = cleared ? answer.code === OpfsIoErrorCode.STORAGE_LOST : answer.ok
      if (!expected) throw new Error(`The reclaim ended with ${JSON.stringify(answer)}`)
    },
    // Closes every handle; a volume whose storage was lost refuses, and goes with this Worker.
    close: async () => void (await request({ kind: OpfsIoKind.DETACH, stamp: false })),
  })
}
