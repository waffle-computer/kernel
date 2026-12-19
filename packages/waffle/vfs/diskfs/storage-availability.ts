import {
  OPFS_VFS,
  StorageUnavailableError,
  VfsError,
  type StorageErrorDetail,
} from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"

const LOCK_DENIED_DOM_ERRORS: ReadonlySet<string> = new Set(["SecurityError", "NotAllowedError"])
const OPFS_ROOT_UNAVAILABLE_DOM_ERRORS: ReadonlySet<string> = new Set([
  "SecurityError",
  "NotAllowedError",
  "UnknownError",
])
const SAH_UNAVAILABLE_DOM_ERRORS: ReadonlySet<string> = new Set([
  "SecurityError",
  "NotAllowedError",
])

/** True when `error` is a typed `STORAGE_UNAVAILABLE` failure. */
export function isStorageUnavailableError(error: unknown): error is VfsError {
  return (
    error instanceof StorageUnavailableError ||
    (error instanceof VfsError && error.code === VfsErrorCode.StorageUnavailable)
  )
}

export function domErrorName(error: unknown): string | undefined {
  if (error instanceof DOMException) return error.name
  if (error && typeof error === "object" && "name" in error && typeof error.name === "string") {
    return error.name
  }
  return undefined
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  const name = domErrorName(error)
  return name ?? String(error)
}

function classifyDomError(
  error: unknown,
  deniedNames: ReadonlySet<string>,
  context: string,
): StorageUnavailableError | undefined {
  if (error instanceof StorageUnavailableError) return error
  const name = domErrorName(error)
  if (name === undefined || !deniedNames.has(name)) return undefined
  return new StorageUnavailableError(`${context}: ${errorMessage(error)}`, OPFS_VFS, {
    cause: error,
  })
}

/** Map missing/denied Web Locks failures to `StorageUnavailableError`; leave other errors alone. */
export function classifyWebLockError(
  error: unknown,
  context = "Web Locks API is unavailable",
): StorageUnavailableError | undefined {
  return classifyDomError(error, LOCK_DENIED_DOM_ERRORS, context)
}

/**
 * The browser's report of a failed operation on the OPFS file at `file`. Only a real
 * `DOMException` or `Error` supplies the name and message; anything else is a plain `Error`.
 */
export function storageErrorDetail(error: unknown, file: string): StorageErrorDetail {
  if (error instanceof DOMException || error instanceof Error) {
    return { name: error.name, message: error.message, file }
  }
  return { name: "Error", message: String(error), file }
}

/** What Chromium raises for a site whose OPFS is broken, and for some old handles after a clear. */
const INVALID_STATE = "InvalidStateError"

export function isInvalidState(error: unknown): boolean {
  return domErrorName(error) === INVALID_STATE
}

interface ListedDirectory {
  entries(): AsyncIterable<readonly [string, Pick<FileSystemHandle, "kind">]>
}

/** Every entry of `dir`, with its name. */
export function listed(dir: FileSystemDirectoryHandle): ReturnType<ListedDirectory["entries"]> {
  return (dir as unknown as ListedDirectory).entries()
}

/**
 * Resolve the directory or file at `path`, or fail `STORAGE_RESTART_REQUIRED` when the browser
 * answers `InvalidStateError` because the site's OPFS is broken. Chromium does that once a handle
 * from before a clear created, opened or removed something, until the site is cleared again. No
 * handle contention looks like this, so no wait or retry ends it.
 *
 * Clearing the site again deletes everything, so a site that works is never reported. One that
 * does fails with the browser's `InvalidStateError`: a clear overtook this call, or another page's
 * clear repaired the site meanwhile.
 */
export async function resolveForOpen<T>(path: string, resolve: () => Promise<T>): Promise<T> {
  try {
    return await resolve()
  } catch (error) {
    if (!isInvalidState(error)) throw error
    const detail = storageErrorDetail(error, path)
    const failure = `OPFS ${path} could not be opened (${detail.name}: ${detail.message})`
    if (!(await opfsBroken())) throw new DOMException(failure, INVALID_STATE)
    throw new VfsError(
      VfsErrorCode.StorageRestartRequired,
      OPFS_VFS,
      `${failure}; the browser's storage for this site fails until the site's data is cleared again`,
      { detail },
    )
  }
}

/**
 * Whether the site's OPFS is broken now. A listing through a fresh root fails with
 * `InvalidStateError` exactly then. One through an older root can fail so in a site that works,
 * once a new page opened OPFS after a clear. A listing changes nothing, whatever it meets.
 */
async function opfsBroken(): Promise<boolean> {
  try {
    await listed(await requireOpfsRoot())
      [Symbol.asyncIterator]()
      .next()
    return false
  } catch (error) {
    return isInvalidState(error)
  }
}

/** Map `createSyncAccessHandle()` permission denial errors, leaving contention to the caller. */
export function classifySyncAccessHandleError(
  error: unknown,
  context = "OPFS FileSystemSyncAccessHandle is unavailable",
): StorageUnavailableError | undefined {
  return classifyDomError(error, SAH_UNAVAILABLE_DOM_ERRORS, context)
}

/** Require `navigator.locks` for OPFS workspace ownership, failing closed when absent. */
export function requireWebLocks(
  context = "Web Locks API is unavailable for OPFS storage",
): LockManager {
  const locks =
    typeof navigator !== "undefined" ? (navigator.locks as LockManager | undefined) : undefined
  if (!locks || typeof locks.request !== "function") {
    throw new StorageUnavailableError(context)
  }
  return locks
}

/** Require `navigator.storage.getDirectory()`, mapping absence or denial to `StorageUnavailableError`. */
export async function requireOpfsRoot(
  context = "OPFS storage is unavailable",
): Promise<FileSystemDirectoryHandle> {
  if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") {
    throw new StorageUnavailableError(`${context}: navigator.storage.getDirectory is missing`)
  }
  try {
    return await navigator.storage.getDirectory()
  } catch (error) {
    const unavailable = classifyDomError(error, OPFS_ROOT_UNAVAILABLE_DOM_ERRORS, context)
    if (unavailable) throw unavailable
    throw error
  }
}

/** Verify a `FileSystemFileHandle` exposes `createSyncAccessHandle()` in this worker realm. */
export function requireSyncAccessHandleCapable(
  handle: FileSystemFileHandle,
): asserts handle is FileSystemFileHandle & {
  createSyncAccessHandle(): Promise<{
    read(buffer: ArrayBufferView, options?: { at?: number }): number
    write(buffer: ArrayBufferView, options?: { at?: number }): number
    truncate(newSize: number): void
    getSize(): number
    flush(): void
    close(): void
  }>
} {
  if (
    typeof (handle as { createSyncAccessHandle?: unknown }).createSyncAccessHandle !== "function"
  ) {
    throw new StorageUnavailableError(
      "OPFS FileSystemSyncAccessHandle is unavailable in this worker",
    )
  }
}
