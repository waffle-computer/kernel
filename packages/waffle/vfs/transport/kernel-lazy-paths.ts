import { decodePathBytes } from "../../core/path-bytes.js"
import { joinPathComponents } from "../bytes.js"
import type { VfsEngine } from "../engine.js"
import type { RetainedDirRef, WalkStop } from "../engine-helpers.js"
import type { ErrnoCode } from "../errno.js"
import { SYMLOOP_MAX, type CallerContext, type PendingFile } from "../types.js"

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

/** What one run of a followed lookup found, and where its walk stopped at a missing name. */
export interface LazyAttempt<T> {
  readonly result: T
  readonly missing: boolean
  readonly stop: WalkStop | undefined
}

export interface LazyLookup<T> {
  readonly engine: VfsEngine
  readonly lazyPaths: LazyPathLookup
  readonly caller: CallerContext
  readonly attempt: () => Promise<LazyAttempt<T>>
  /** The path as the guest asked for it, for lazy matching. */
  readonly asked: () => Promise<string | undefined>
  /** Runs the loader. False ends the lookup with what it has. */
  readonly load: (matched: LazyPathMatch) => Promise<boolean>
  /** False once the request may no longer finish. */
  readonly canAdmit: () => boolean
}

export interface LazyOutcome<T> {
  readonly result: T
  readonly retried: boolean
  /** A loader may still provide the missing name, so the miss must not be cached. */
  readonly loadable: boolean
}

/**
 * What may load a missing name, or `undefined` if its path cannot be told. After links it is the name
 * they lead to, spelled without them. The path as asked still counts, for a prefix that is itself
 * below a link.
 */
async function matchMissing<T>(
  { engine, lazyPaths, caller, asked }: LazyLookup<T>,
  stop: WalkStop | undefined,
): Promise<{ readonly matched?: LazyPathMatch | undefined } | undefined> {
  if (lazyPaths.isEmpty) return {}
  let unknown = false
  if (stop && stop.symlinksFollowed > 0) {
    const names = [stop.name].concat(stop.rest.toReversed())
    const dir = { mountId: stop.mount.id, dirIno: stop.dir }
    const rest = joinPathComponents(names, false)
    const landing = await resolveLogicalPathForDir(engine, rest, dir, caller)
    const matched = landing === undefined ? undefined : lazyPaths.match(landing)
    if (matched) return { matched }
    unknown = landing === undefined
  }
  const path = await asked()
  const matched = path === undefined ? undefined : lazyPaths.match(path)
  if (matched) return { matched }
  return unknown || path === undefined ? undefined : {}
}

/**
 * Runs a followed lookup, and again after each load that a missing name on its way calls for. The
 * guest never looks the target of a link up by its own name, so that is done here. A link that is
 * loaded can lead to another missing name, so this goes on for as many links as one path may
 * follow. `undefined` when the request may no longer finish.
 */
export async function lookUpLoading<T>(lookup: LazyLookup<T>): Promise<LazyOutcome<T> | undefined> {
  const { lazyPaths } = lookup
  const loaded = new Set<string>()
  let retried = false
  for (;;) {
    const epochBefore = lazyPaths.epoch
    const { result, missing, stop } = await lookup.attempt()
    if (!missing) return { result, retried, loadable: false }
    const miss = await matchMissing(lookup, stop)
    const matched = miss?.matched
    if (matched && !loaded.has(matched.path) && loaded.size <= SYMLOOP_MAX) {
      loaded.add(matched.path)
      if (!(await lookup.load(matched))) return { result, retried: true, loadable: true }
    } else if (retried || lazyPaths.epoch === epochBefore) {
      return { result, retried, loadable: miss === undefined || matched !== undefined }
    }
    if (!lookup.canAdmit()) return undefined
    retried = true
  }
}
