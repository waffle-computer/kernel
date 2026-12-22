import { decodePathBytes } from "../../core/path-bytes.js"
import type { VfsEngine } from "../engine.js"
import type { FollowedLink, RetainedDirRef } from "../engine-helpers.js"
import { Errno, isVfsErrnoError, type ErrnoCode } from "../errno.js"
import { SYMLOOP_MAX, type CallerContext, type PendingFile } from "../types.js"
import { namesAlongLinks } from "../shared/lazy-names.js"

const SLASH = 0x2f

/** Directory prefixes materialized lazily on ENOENT. */
export interface LazyPathSpec {
  readonly prefixes: readonly string[]
}

/** Registration handle returned by `runtime.filesystem.registerLazyPaths`. */
export interface LazyPathRegistration {
  /** Remove materialized prefixes and bump epoch so concurrent misses retry once. */
  markMaterialized(spec: Partial<LazyPathSpec>): void
  /** Unregister all remaining prefixes and stop intercepting ENOENT. */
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
  servePending?(file: PendingFile, signal: AbortSignal): Promise<void>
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
 * prefix, await per-waiter materialization and signal retry; otherwise signal retry once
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

/** What one run of a followed lookup found, and the links it followed on its way. */
interface LazyAttempt<T> {
  readonly result: T
  readonly missing: boolean
  readonly followed: readonly FollowedLink[]
}

interface LazyLookup<T> {
  readonly engine: VfsEngine
  readonly lazyPaths: LazyPathLookup
  readonly caller: CallerContext
  /** The path as the guest asked for it, from `cwd`. */
  readonly path: Uint8Array
  readonly cwd: RetainedDirRef | undefined
  /** The guest reaches nothing outside `cwd`. */
  readonly confined: boolean
  readonly signal: AbortSignal | undefined
  readonly cancelErrno: ErrnoCode
  /** False once the request may no longer finish. */
  readonly canAdmit: () => boolean
  readonly attempt: () => Promise<LazyAttempt<T>>
}

interface LazyOutcome<T> {
  readonly result: T
  readonly retried: boolean
  /** A loader may still provide the missing name, so the miss must not be cached. */
  readonly loadable: boolean
  /** The first load that failed, if the path is still missing. */
  readonly failure: { readonly error: unknown } | undefined
}

/** Most names one lookup asks for: two for each link it may follow, and the path itself. */
const MAX_NAMES_ASKED = 2 * SYMLOOP_MAX + 1

interface LazyMatches {
  readonly matches: readonly LazyPathMatch[]
  /** The directory the path starts from has no name now, so what may load the path is unknown. */
  readonly nameless: boolean
}

/** What may load a missing path, by any of the names it goes by (`namesAlongLinks`). */
async function matchMissing<T>(
  { engine, lazyPaths, caller, path, cwd, confined }: LazyLookup<T>,
  followed: readonly FollowedLink[],
): Promise<LazyMatches> {
  if (lazyPaths.isEmpty || path.byteLength === 0) return { matches: [], nameless: false }
  const names = namesAlongLinks(decodePathBytes(path), followed)
  const relative = names.some((name) => !name.startsWith("/"))
  const start = relative ? await directoryName(engine, cwd, caller) : "/"
  const matches: LazyPathMatch[] = []
  for (const name of names) {
    const absolute = name.startsWith("/")
    if (start === undefined && (confined || !absolute)) continue
    const full = normalizeLazyPath(absolute ? name : `${start}/${name}`)
    // Folding `..` out of a name can take it out of the directory, where the walk never goes.
    if (confined && !matchesLazyPrefix(full, normalizeLazyPrefix(start ?? "/"))) continue
    const matched = lazyPaths.match(full)
    if (matched) matches.push(matched)
  }
  return { matches, nameless: start === undefined }
}

async function directoryName(
  engine: VfsEngine,
  dir: RetainedDirRef | undefined,
  caller: CallerContext,
): Promise<string | undefined> {
  if (!dir) return "/"
  try {
    return decodePathBytes(await engine.reconstructRetainedDirPath(dir, caller))
  } catch {
    return undefined
  }
}

function isCancellation(error: unknown): boolean {
  if (!isVfsErrnoError(error)) return false
  const { errno } = error
  return errno === Errno.EINTR || errno === Errno.ECANCELED || errno === Errno.ESRCH
}

/**
 * Runs a followed lookup, and again after each load that a missing name on its way calls for. The
 * loader is asked for each name the path goes by, in the order of `namesAlongLinks` and each once,
 * until the lookup finds something. A load can put a link in place, which adds names. A failed load
 * does not keep it from the other names. `undefined` when the request may no longer finish.
 */
export async function lookUpLoading<T>(lookup: LazyLookup<T>): Promise<LazyOutcome<T> | undefined> {
  const { lazyPaths, signal, cancelErrno, canAdmit } = lookup
  const asked = new Set<string>()
  let failure: LazyOutcome<T>["failure"]
  let retried = false
  let settled = false
  const load = async (matched: LazyPathMatch) => {
    asked.add(matched.path)
    try {
      await lazyPaths.materialize(matched, signal, cancelErrno)
    } catch (error) {
      if (signal?.aborted || !canAdmit() || isCancellation(error)) throw error
      failure ??= { error }
    }
  }
  for (;;) {
    const epochBefore = lazyPaths.epoch
    const { result, missing, followed } = await lookup.attempt()
    if (!missing) return { result, retried, loadable: false, failure: undefined }
    const { matches, nameless } = await matchMissing(lookup, followed)
    const next = matches.find(({ path }) => !asked.has(path))
    if (next && asked.size < MAX_NAMES_ASKED) {
      await load(next)
      settled = false
    } else if (settled || lazyPaths.epoch === epochBefore) {
      return { result, retried, loadable: nameless || matches.length > 0, failure }
    } else {
      // Something else may have been loaded meanwhile, which one more look settles.
      settled = true
    }
    if (!canAdmit()) return undefined
    retried = true
  }
}
