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
    const lazyEpochBefore = this.lazyPaths?.epoch ?? 0
    let lease = await this.tryAcquire(path, cwdContext)
    if (
      !lease &&
      (await this.materializeOrShouldRetry(path, cwdContext, lazyEpochBefore, signal))
    ) {
      if (signal?.aborted) throw new VfsErrnoError(Errno.ECANCELED, "Executable lease cancelled")
      lease = await this.tryAcquire(path, cwdContext)
    }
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

  private tryAcquire(
    path: string,
    cwdContext: ExecutableCwdContext | undefined,
  ): Promise<VfsExecutableLease | undefined> {
    return cwdContext
      ? this.acquireWithCwd(path, cwdContext)
      : this.engine.acquireExecutableLease(path, this.caller)
  }

  private async acquireWithCwd(
    path: string,
    cwdContext: ExecutableCwdContext,
  ): Promise<VfsExecutableLease | undefined> {
    let acquired: VfsExecutableLease | undefined
    try {
      return await this.withCwdRef(cwdContext, async (cwd) => {
        const lease = await this.engine.acquireExecutableLease(
          path,
          this.caller,
          cwd ? { cwd, allowRelative: true } : { allowRelative: true },
        )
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
    const lazyEpochBefore = this.lazyPaths?.epoch ?? 0
    let probe = await this.tryProbe(path, cwdContext)
    if (
      !probe &&
      (await this.materializeOrShouldRetry(path, cwdContext, lazyEpochBefore, signal))
    ) {
      if (signal?.aborted) throw new VfsErrnoError(Errno.ECANCELED, "Executable probe cancelled")
      probe = await this.tryProbe(path, cwdContext)
    }
    return probe ? serializeExecutableProbe(probe) : undefined
  }

  private tryProbe(
    path: string,
    cwdContext: ExecutableCwdContext | undefined,
  ): Promise<VfsExecutableProbe | undefined> {
    return cwdContext
      ? this.withCwdRef(cwdContext, (cwd) =>
          this.engine.probeExecutable(
            path,
            this.caller,
            cwd ? { cwd, allowRelative: true } : { allowRelative: true },
          ),
        )
      : this.engine.probeExecutable(path, this.caller)
  }

  private async materializeOrShouldRetry(
    path: string,
    cwdContext: ExecutableCwdContext | undefined,
    epochBefore: number,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const lazyPaths = this.lazyPaths
    if (!lazyPaths) return false
    if (lazyPaths.isEmpty) return lazyPaths.epoch !== epochBefore
    const logical = await this.resolveLogicalPath(path, cwdContext)
    if (logical !== undefined) {
      const matched = lazyPaths.match(logical)
      if (matched !== undefined) {
        await lazyPaths.materialize(matched, signal, Errno.ECANCELED)
        return true
      }
    }
    return lazyPaths.epoch !== epochBefore
  }

  private async resolveLogicalPath(
    path: string,
    cwdContext: ExecutableCwdContext | undefined,
  ): Promise<string | undefined> {
    if (path.length === 0) return undefined
    if (path.startsWith("/")) return normalizeLazyPath(path)
    if (!cwdContext) return normalizeLazyPath(path)
    try {
      const base = await this.withCwdRef(cwdContext, async (cwd) => {
        if (!cwd) return "/"
        return decodePathBytes(await this.engine.reconstructRetainedDirPath(cwd, this.caller))
      })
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
