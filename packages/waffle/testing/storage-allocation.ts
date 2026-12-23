export const STORAGE_ALLOCATION_PREFIX = "waffle-"
export const OPFS_TEST_PREFIX = `${STORAGE_ALLOCATION_PREFIX}opfs-test-`

/** Unpadded base64url of the JSON workspace name, which is a valid name in OPFS. */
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

/** A stopped Worker's open file can outlive it for a moment, and its entry cannot be removed before that. */
const REMOVAL_LIMIT_MS = 8000
const REMOVAL_PAUSE_MS = 20
const CONTENDED = "NoModificationAllowedError"
const NOT_THERE = "NotFoundError"

function errorName(error: unknown): string | undefined {
  return error instanceof DOMException ? error.name : undefined
}

async function removeIfPresent(name: string): Promise<void> {
  const deadline = performance.now() + REMOVAL_LIMIT_MS
  for (;;) {
    try {
      const root = await navigator.storage.getDirectory()
      return await root.removeEntry(name, { recursive: true })
    } catch (error) {
      if (errorName(error) === NOT_THERE) return
      if (errorName(error) !== CONTENDED || performance.now() > deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, REMOVAL_PAUSE_MS))
    }
  }
}

/** The entry itself, and the file of a saved volume with that name, which has a random part behind it. */
async function entriesOf(name: string): Promise<string[]> {
  const root = await navigator.storage.getDirectory()
  const found: string[] = []
  for await (const entry of root.keys())
    if (entry === name || entry.startsWith(`${name}.`)) found.push(entry)
  return found
}

/** Delete what an `opfs-directory` entry owns, `<name>` and the volume of that name, and verify both are gone. */
export async function removeOpfsDirectoryEntry(name: string): Promise<void> {
  for (const entry of await entriesOf(name)) await removeIfPresent(entry)
  const remaining = await entriesOf(name)
  if (remaining.length) throw new Error(`OPFS entries remain: ${remaining.join(", ")}`)
}
