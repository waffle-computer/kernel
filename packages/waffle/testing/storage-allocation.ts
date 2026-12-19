import { retryHandoff } from "../vfs/diskfs/opfs-handoff.js"
import { findStorageRoot } from "../vfs/diskfs/opfs-layout.js"
import { DEFAULT_HANDOFF_TIMEOUT_MS } from "../vfs/diskfs/opfs-messages.js"
import { domErrorName } from "../vfs/diskfs/storage-availability.js"

export const STORAGE_ALLOCATION_PREFIX = "waffle-"
export const OPFS_TEST_PREFIX = `${STORAGE_ALLOCATION_PREFIX}opfs-test-`

/** The OPFS storage suite uses unpadded base64url of the JSON workspace name. */
export function encodeOpfsDirectory(logical: string): string {
  const encoded = btoa(JSON.stringify(logical))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")
  return `${STORAGE_ALLOCATION_PREFIX}${encoded}`
}

/** Optional runner bookkeeping. The acknowledgement must precede every storage open. */
export type StorageEntry = { kind: "opfs-directory"; name: string } | ServiceWorkerEntry
export interface ServiceWorkerEntry {
  readonly kind: "service-worker"
  readonly name: string
  readonly clientURL: string
  readonly scriptURL: string
}
export interface StorageAllocationHooks {
  name(): string
  allocate(entry: StorageEntry): Promise<void>
}
/** A cleanup fault must not erase the storage assertion that caused cleanup. */
export async function withStorageCleanup(
  run: () => Promise<void>,
  cleanup: () => Promise<void>,
): Promise<void> {
  let primary: { error: unknown } | undefined
  let cleanupFailure: { error: unknown } | undefined
  try {
    await run()
  } catch (error) {
    primary = { error }
  } finally {
    try {
      await cleanup()
    } catch (error) {
      cleanupFailure = { error }
    }
  }
  if (primary && cleanupFailure)
    throw new AggregateError(
      [primary.error, cleanupFailure.error],
      "Storage case and fixture cleanup failed",
    )
  if (primary) throw primary.error
  if (cleanupFailure) throw cleanupFailure.error
}

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError"
}

async function childDirectory(
  parent: FileSystemDirectoryHandle,
  name: string,
): Promise<FileSystemDirectoryHandle | undefined> {
  try {
    return await parent.getDirectoryHandle(name)
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

/** Every engine refuses to remove a file, or a directory above one, while a sync handle is open. */
function isRemovalContention(error: unknown): boolean {
  return domErrorName(error) === "NoModificationAllowedError"
}

/**
 * Change OPFS entries a disposed runtime used, as Waffle does after a lock handoff: a stopped I/O
 * Worker's handles can outlive the proof of its exit, so contention is waited out for the default
 * handoff budget, and then fails with the browser's error. Each attempt changes what `lookup` found
 * just before it, never a handle from before a clear.
 */
export async function afterHandoff<Found, T>(
  lookup: () => Promise<Found>,
  change: (found: Found) => Promise<T>,
  contended: (error: unknown, found: Found) => boolean | Promise<boolean> = isRemovalContention,
): Promise<T> {
  let found = await lookup()
  const attempt = () =>
    change(found).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
  return retryHandoff(attempt, {
    deadline: performance.now() + DEFAULT_HANDOFF_TIMEOUT_MS,
    retry: async (error) => {
      if (!(await contended(error, found))) throw error
    },
    expired: (error) => error,
    beforeRetry: async () => {
      found = await lookup()
    },
  })
}

async function removeIfPresent(
  parent: () => Promise<FileSystemDirectoryHandle | undefined>,
  name: string,
): Promise<void> {
  try {
    await afterHandoff(parent, async (dir) => dir?.removeEntry(name, { recursive: true }))
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
}

/** The directory holding every volume, or undefined on a site that has none. */
export async function disksDirectory(): Promise<FileSystemDirectoryHandle | undefined> {
  const storage = await findStorageRoot("OPFS test storage")
  if (!storage) return undefined
  return childDirectory(await navigator.storage.getDirectory(), storage.disks)
}

/** The diskfs volume directory an `opfs-directory` entry names, or undefined when absent. */
export async function opfsVolumeDirectory(
  name: string,
): Promise<FileSystemDirectoryHandle | undefined> {
  const disks = await disksDirectory()
  return disks && childDirectory(disks, name)
}

/** Delete what an `opfs-directory` entry owns, `<name>` and its diskfs volume, and verify both are gone. */
export async function removeOpfsDirectoryEntry(name: string): Promise<void> {
  const root = () => navigator.storage.getDirectory()
  await removeIfPresent(root, name)
  await removeIfPresent(disksDirectory, name)
  if (await childDirectory(await root(), name)) throw new Error(`OPFS directory remains: ${name}`)
  if (await opfsVolumeDirectory(name)) throw new Error(`OPFS volume remains: ${name}`)
}
