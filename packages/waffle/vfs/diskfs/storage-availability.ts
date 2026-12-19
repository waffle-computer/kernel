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

function isInvalidState(error: unknown): boolean {
  return domErrorName(error) === "InvalidStateError"
}

/** Tries before `InvalidStateError` counts as broken storage although a listing works. */
const MAX_INVALID_STATES = 3

/**
 * Resolve the directory or file at `path`, or fail `STORAGE_RESTART_REQUIRED` when the browser
 * answers `InvalidStateError` because the site's OPFS is broken. Chromium does that once a handle
 * from before a clear created, opened or removed something, until the site is cleared again. No
 * handle contention looks like this, so no wait ends it.
 *
 * Clearing the site again deletes everything, so a site that works must not be reported. There the
 * error means that a clear overtook this call, or that another page's clear repaired the site
 * meanwhile, so `resolve` runs again. It must not keep an OPFS root from one run to the next.
 */
export async function resolveForOpen<T>(path: string, resolve: () => Promise<T>): Promise<T> {
  for (let met = 1; ; met++) {
    try {
      return await resolve()
    } catch (error) {
      if (!isInvalidState(error)) throw error
      if (met === MAX_INVALID_STATES || (await listingFails())) throw brokenStorage(error, path)
    }
  }
}

/**
 * Whether the site's OPFS cannot be listed through a fresh root, as in a broken site. A listing
 * through an older root can fail in a site that works, once a new page used OPFS after a clear.
 */
async function listingFails(): Promise<boolean> {
  try {
    await listed(await requireOpfsRoot())
      [Symbol.asyncIterator]()
      .next()
    return false
  } catch (error) {
    return isInvalidState(error)
  }
}

function brokenStorage(error: unknown, path: string): VfsError {
  const detail = storageErrorDetail(error, path)
  return new VfsError(
    VfsErrorCode.StorageRestartRequired,
    OPFS_VFS,
    `OPFS ${path} could not be opened (${detail.name}: ${detail.message}); ` +
      "the browser's storage for this site fails until the site's data is cleared again",
    { detail },
  )
}

/** An entry of an OPFS directory. */
export type OpfsEntry = Pick<FileSystemHandle, "kind" | "name">

/**
 * The listing part of an OPFS directory handle. Not `entries()`, nor the handle's own iterator,
 * which is the same: WebKit 27.2 can crash the whole page when a Worker stops while it waits for
 * one of their results, including on a reload or navigation.
 */
export interface ListedDirectory {
  values(): AsyncIterable<OpfsEntry>
}

/** Every entry of `dir`. */
export function listed(dir: FileSystemDirectoryHandle): AsyncIterable<OpfsEntry> {
  return (dir as unknown as ListedDirectory).values()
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
