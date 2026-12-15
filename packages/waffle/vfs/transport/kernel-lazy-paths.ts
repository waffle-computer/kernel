import { decodePathBytes } from "../../core/path-bytes.js"
import type { VfsEngine } from "../engine.js"
import type { RetainedDirRef } from "../engine-helpers.js"
import type { ErrnoCode } from "../errno.js"
import type { CallerContext } from "../types.js"

const SLASH = 0x2f

/** Exact normalized paths and optional directory prefixes materialized lazily on ENOENT. */
export interface LazyPathSpec {
  readonly paths: readonly string[]
  readonly prefixes?: readonly string[]
}

/** Registration handle returned by `runtime.filesystem.registerLazyPaths`. */
export interface LazyPathRegistration {
  /** Remove materialized paths/prefixes and bump epoch so concurrent misses retry once. */
  markMaterialized(spec: Partial<LazyPathSpec>): void
  /** Unregister all remaining paths/prefixes and stop intercepting ENOENT. */
  dispose(): void
}

/** Consumer-supplied async materializer invoked with a per-flight `AbortSignal`. */
export type LazyPathMaterializer = (path: string, signal: AbortSignal) => Promise<void>

/** Matched registration entry for a missing logical path. */
export interface LazyPathMatch {
  readonly registrationId: number
  readonly path: string
}

/** Narrow lookup and materialization contract shared across VFS transport and worker layers. */
export interface LazyPathLookup {
  readonly isEmpty: boolean
  readonly epoch: number
  match(normalizedPath: string): LazyPathMatch | undefined
  materialize(
    matched: LazyPathMatch,
    signal: AbortSignal | undefined,
    cancelErrno: ErrnoCode,
  ): Promise<void>
}

/** Normalize a logical absolute path without `.`/`..`/empty segments. `..` above `/` stays `/`. */
export function normalizeLazyPath(raw: string): string {
  const parts: string[] = []
  const full = raw.startsWith("/") ? raw : `/${raw}`
  for (const part of full.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return `/${parts.join("/")}`
}

/** Normalize a directory prefix to always start and end with `/`. */
export function normalizeLazyPrefix(raw: string): string {
  const normalized = normalizeLazyPath(raw)
  return normalized === "/" ? "/" : `${normalized}/`
}

/** Test whether a normalized absolute path falls within a normalized directory prefix. */
function matchesLazyPrefix(path: string, prefix: string): boolean {
  if (prefix === "/") return true
  if (path.startsWith(prefix)) return true
  return path.length === prefix.length - 1 && prefix.startsWith(path)
}

/** Test whether a normalized absolute path matches any prefix in a normalized prefix collection. */
export function matchesAnyLazyPrefix(prefixes: Iterable<string>, path: string): boolean {
  for (const prefix of prefixes) {
    if (matchesLazyPrefix(path, prefix)) return true
  }
  return false
}

/**
 * Resolve a guest lookup `(rawPath, dirRef)` to its logical canonical absolute path for lazy
 * matching. Returns `undefined` for empty paths or unreachable/unlinked directories.
 */
export async function resolveLogicalPathForDir(
  engine: VfsEngine,
  rawPath: Uint8Array,
  dirRef: RetainedDirRef | undefined,
  caller: CallerContext,
): Promise<string | undefined> {
  if (rawPath.byteLength === 0) return undefined
  if (rawPath[0] === SLASH) return normalizeLazyPath(decodePathBytes(rawPath))
  const rel = decodePathBytes(rawPath)
  if (!dirRef) return normalizeLazyPath(rel)
  try {
    const base = decodePathBytes(await engine.reconstructRetainedDirPath(dirRef, caller))
    return normalizeLazyPath(`${base}/${rel}`)
  } catch {
    return undefined
  }
}

/**
 * Handle an `ENOENT` miss outside `runSerializedMutation`: if `logicalPath` matches a registered
 * lazy path/prefix, await per-waiter materialization and signal retry; otherwise signal retry once
 * if a concurrent `markMaterialized`/`dispose` bumped the registry epoch mid-lookup.
 */
export async function tryMaterializeOrShouldRetry(
  lazyPaths: LazyPathLookup,
  logicalPath: string | undefined,
  epochBefore: number,
  signal: AbortSignal | undefined,
  cancelErrno: ErrnoCode,
): Promise<boolean> {
  if (logicalPath !== undefined) {
    const matched = lazyPaths.match(logicalPath)
    if (matched !== undefined) {
      await lazyPaths.materialize(matched, signal, cancelErrno)
      return true
    }
  }
  return lazyPaths.epoch !== epochBefore
}
