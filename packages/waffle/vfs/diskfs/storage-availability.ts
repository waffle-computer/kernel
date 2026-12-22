import {
  OPFS_VFS,
  StorageUnavailableError,
  VfsError,
  type StorageErrorDetail,
} from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"
import { settled } from "./storage-calls.js"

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

/** The browser could not compare the roots. Reading through the original root may be unsafe. */
export class OpfsRootCheckError extends VfsError {}

/**
 * Chromium distinguishes OPFS roots across an all-storage clear even though both names are "".
 * Compare handles only. A second listing can itself go stale and delete the replacement's files.
 * Let callers distinguish a mismatch from a failed comparison. Only a match permits cleanup or
 * a diagnosis of broken storage.
 */
export async function isCurrentOpfsRoot(root: FileSystemDirectoryHandle): Promise<boolean> {
  return comparedRoots(root, requireOpfsRoot())
}

/**
 * Whether this Worker's `root` is another one than `noted`, which may come from another Worker's
 * message. A handle that cannot be compared any more proves nothing: WebKit 27.2 answers
 * `InvalidStateError` for every handle from before its network process restarted, though the files
 * are all there, and for a clone from before a clear. It keeps the site's Web Locks through both, so
 * a lock from before still keeps newer pages out. Chromium, whose locks a clear splits, gives a
 * running Worker no such error. Other failures throw as above.
 */
export async function isAnotherOpfsRoot(
  noted: FileSystemDirectoryHandle,
  root: FileSystemDirectoryHandle,
): Promise<boolean> {
  try {
    return !(await comparedRoots(noted, Promise.resolve(root)))
  } catch (error) {
    if (domErrorName((error as OpfsRootCheckError).cause) === "InvalidStateError") return false
    throw error
  }
}

async function comparedRoots(
  root: FileSystemDirectoryHandle,
  other: Promise<FileSystemDirectoryHandle>,
): Promise<boolean> {
  try {
    return await settled(root.isSameEntry(await other))
  } catch (cause) {
    const code = isStorageUnavailableError(cause)
      ? VfsErrorCode.StorageUnavailable
      : VfsErrorCode.IoError
    throw new OpfsRootCheckError(code, OPFS_VFS, "Could not verify the OPFS root", { cause })
  }
}

/**
 * Only the initial listing can report a failure of the current OPFS root. A child lookup may be
 * using a permanently stale handle. Never replay it or start another election here. The caller
 * can retry the whole open, which acquires a new root before resolving any children.
 */
export async function resolveForOpen<T>(
  path: string,
  operation: Promise<T>,
  initialRoot?: FileSystemDirectoryHandle,
): Promise<T> {
  try {
    return await operation
  } catch (error) {
    if (domErrorName(error) !== "InvalidStateError") throw error
    const detail = storageErrorDetail(error, path)
    const current = initialRoot && (await isCurrentOpfsRoot(initialRoot).catch(() => false))
    throw new VfsError(
      current ? VfsErrorCode.StorageRestartRequired : VfsErrorCode.IoError,
      OPFS_VFS,
      `OPFS ${path} could not be opened (${detail.name}: ${detail.message})`,
      { detail },
    )
  }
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
    return await settled(navigator.storage.getDirectory())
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
