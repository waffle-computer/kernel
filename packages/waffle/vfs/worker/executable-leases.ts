import { withPendingContent } from "../transport/pending-wait.js"
import { decodePathBytes } from "../../core/path-bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { VfsEngine } from "../engine.js"
import type { RetainedDirRef } from "../engine-helpers.js"
import type {
  CallerContext,
  ExecutableCwdContext,
  VfsExecutableLease,
  VfsExecutableProbe,
} from "../types.js"
import { normalizeLazyPath } from "../transport/kernel-lazy-paths.js"
import type { LazyPathRegistry } from "./lazy-paths.js"
import { okResponse as ok, type HandledRequest } from "./page-replies.js"

function serializeExecutableProbe(probe: VfsExecutableProbe) {
  return {
    path: probe.path,
    ...(probe.hostMount ? { hostMount: true } : {}),
    fileIdentity: probe.fileIdentity,
    contentVersion: probe.contentVersion,
    metadataVersion: probe.metadataVersion,
    entryVersion: probe.entryVersion,
    size: Number(probe.size),
    ...(probe.verifiedDigest !== undefined ? { verifiedDigest: probe.verifiedDigest } : {}),
    ...(probe.reusable === false ? { reusable: false } : {}),
    ...(probe.pending ? { pending: true as const } : {}),
    prefix: probe.prefix,
  }
}

/**
 * Kernel-worker table of pinned VFS executable leases and unpinned executable probes.
 * Drains every active lease on kernel disposal so tmpfs/diskfs pins are never leaked.
 */
export class ExecutableLeaseTable {
  private readonly leases = new Map<number, VfsExecutableLease>()
  private nextId = 1

  constructor(
    private readonly engine: VfsEngine,
    private readonly withCwdRef: <T>(
      cwdContext: ExecutableCwdContext,
      fn: (cwd: RetainedDirRef | undefined) => Promise<T>,
    ) => Promise<T>,
    private readonly caller: CallerContext,
    private readonly lazyPaths?: LazyPathRegistry,
  ) {}

  get size(): number {
    return this.leases.size
  }

  async acquire(
    reqId: number,
    path: string,
    cwdContext?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<HandledRequest> {
    if (signal?.aborted) throw new VfsErrnoError(Errno.ECANCELED, "Executable lease cancelled")
    const lease = await this.acquireBound(path, cwdContext, signal)
    if (!lease) return ok(reqId, undefined)
    if (signal?.aborted) {
      await lease.release().catch(() => {})
      throw new VfsErrnoError(Errno.ECANCELED, "Executable lease cancelled")
    }
    const leaseId = this.nextId++
    this.leases.set(leaseId, lease)
    const payload = {
      leaseId,
      ...serializeExecutableProbe(lease),
    }
    return ok(reqId, payload, () => this.release(leaseId))
  }

  private withBoundCwd<T>(
    cwdContext: ExecutableCwdContext | undefined,
    fn: (cwd: RetainedDirRef | undefined) => Promise<T>,
  ): Promise<T> {
    if (!cwdContext) return fn(undefined)
    return this.withCwdRef(cwdContext, fn)
  }

  private acquireWithDir(
    path: string,
    allowRelative: boolean,
    cwd: RetainedDirRef | undefined,
  ): Promise<VfsExecutableLease | undefined> {
    if (!allowRelative) return this.engine.acquireExecutableLease(path, this.caller)
    return this.engine.acquireExecutableLease(
      path,
      this.caller,
      cwd ? { cwd, allowRelative: true } : { allowRelative: true },
    )
  }

  private async acquireBound(
    path: string,
    cwdContext: ExecutableCwdContext | undefined,
    signal: AbortSignal | undefined,
  ): Promise<VfsExecutableLease | undefined> {
    let acquired: VfsExecutableLease | undefined
    try {
      return await this.withBoundCwd(cwdContext, async (cwd) => {
        const lazyEpochBefore = this.lazyPaths?.epoch ?? 0
        const allowRelative = cwdContext !== undefined
        const acquire = () =>
          withPendingContent(this.engine, this.lazyPaths, signal, Errno.ECANCELED, () =>
            this.acquireWithDir(path, allowRelative, cwd),
          )
        let lease = await acquire()
        if (
          !lease &&
          (await this.materializeOrShouldRetry(path, allowRelative, cwd, lazyEpochBefore, signal))
        ) {
          if (signal?.aborted) {
            throw new VfsErrnoError(Errno.ECANCELED, "Executable lease cancelled")
          }
          lease = await acquire()
        }
        acquired = lease
        return lease
      })
    } catch (error) {
      if (acquired) await acquired.release().catch(() => {})
      throw error
    }
  }

  async read(reqId: number, leaseId: number, maxBytes: number): Promise<HandledRequest> {
    const lease = this.leases.get(leaseId)
    if (!lease) throw new VfsErrnoError(Errno.EBADF, `Unknown executable lease ${leaseId}`)
    const bytes = await lease.readAll(maxBytes)
    return {
      response: { id: reqId, ok: true, result: bytes },
      transfer: [bytes.buffer],
    }
  }

  async release(leaseId: number): Promise<void> {
    const lease = this.leases.get(leaseId)
    if (!lease) return
    this.leases.delete(leaseId)
    await lease.release()
  }

  async probe(
    path: string,
    cwdContext?: ExecutableCwdContext,
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof serializeExecutableProbe> | undefined> {
    if (signal?.aborted) throw new VfsErrnoError(Errno.ECANCELED, "Executable probe cancelled")
    const probe = await this.withBoundCwd(cwdContext, async (cwd) => {
      const lazyEpochBefore = this.lazyPaths?.epoch ?? 0
      const allowRelative = cwdContext !== undefined
      let found = await this.probeWithDir(path, allowRelative, cwd)
      if (
        !found &&
        (await this.materializeOrShouldRetry(path, allowRelative, cwd, lazyEpochBefore, signal))
      ) {
        if (signal?.aborted) throw new VfsErrnoError(Errno.ECANCELED, "Executable probe cancelled")
        found = await this.probeWithDir(path, allowRelative, cwd)
      }
      return found
    })
    return probe ? serializeExecutableProbe(probe) : undefined
  }

  private probeWithDir(
    path: string,
    allowRelative: boolean,
    cwd: RetainedDirRef | undefined,
  ): Promise<VfsExecutableProbe | undefined> {
    if (!allowRelative) return this.engine.probeExecutable(path, this.caller)
    return this.engine.probeExecutable(
      path,
      this.caller,
      cwd ? { cwd, allowRelative: true } : { allowRelative: true },
    )
  }

  private async materializeOrShouldRetry(
    path: string,
    allowRelative: boolean,
    cwd: RetainedDirRef | undefined,
    epochBefore: number,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const lazyPaths = this.lazyPaths
    if (!lazyPaths) return false
    if (lazyPaths.isEmpty) return lazyPaths.epoch !== epochBefore
    const logical = await this.resolveLogicalPathWithDir(path, allowRelative, cwd)
    if (logical !== undefined) {
      const matched = lazyPaths.match(logical)
      if (matched !== undefined) {
        await lazyPaths.materialize(matched, signal, Errno.ECANCELED)
        return true
      }
    }
    return lazyPaths.epoch !== epochBefore
  }

  private async resolveLogicalPathWithDir(
    path: string,
    allowRelative: boolean,
    cwd: RetainedDirRef | undefined,
  ): Promise<string | undefined> {
    if (path.length === 0) return undefined
    if (path.startsWith("/")) return normalizeLazyPath(path)
    if (!allowRelative || !cwd) return normalizeLazyPath(path)
    try {
      const base = decodePathBytes(await this.engine.reconstructRetainedDirPath(cwd, this.caller))
      return normalizeLazyPath(`${base}/${path}`)
    } catch {
      return undefined
    }
  }

  async releaseAll(attempt: (op: () => Promise<unknown>) => Promise<void>): Promise<void> {
    for (const [leaseId, lease] of Array.from(this.leases)) {
      this.leases.delete(leaseId)
      await attempt(() => lease.release())
    }
  }
}
