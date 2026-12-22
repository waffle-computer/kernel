import { withPendingContent } from "../transport/pending-wait.js"
import { encodePathBytes } from "../../core/path-bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { VfsEngine } from "../engine.js"
import type { AcquireExecutableOptions } from "../engine-host-ops.js"
import type { FollowedLink, RetainedDirRef } from "../engine-helpers.js"
import type {
  CallerContext,
  ExecutableCwdContext,
  VfsExecutableLease,
  VfsExecutableProbe,
} from "../types.js"
import { lookUpLoading } from "../transport/kernel-lazy-paths.js"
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

  /**
   * Runs `find` on `path`, with lazy paths loaded on the way: a program may be a link to a file
   * that is still to be loaded.
   */
  private async findLoading<T>(
    path: string,
    cwdContext: ExecutableCwdContext | undefined,
    cwd: RetainedDirRef | undefined,
    signal: AbortSignal | undefined,
    find: (options: AcquireExecutableOptions) => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const { engine, caller, lazyPaths } = this
    const options = { cwd, allowRelative: cwdContext !== undefined }
    if (!lazyPaths) return find(options)
    const outcome = await lookUpLoading<T | undefined>({
      engine,
      lazyPaths,
      caller,
      path: encodePathBytes(path),
      cwd,
      confined: false,
      signal,
      cancelErrno: Errno.ECANCELED,
      canAdmit: () => true,
      async attempt() {
        if (signal?.aborted) throw new VfsErrnoError(Errno.ECANCELED, "Executable lookup cancelled")
        const followed: FollowedLink[] = []
        const result = await find({ ...options, followed })
        return { result, missing: result === undefined, followed }
      },
    })
    if (outcome?.failure) throw outcome.failure.error
    return outcome?.result
  }

  private async acquireBound(
    path: string,
    cwdContext: ExecutableCwdContext | undefined,
    signal: AbortSignal | undefined,
  ): Promise<VfsExecutableLease | undefined> {
    let acquired: VfsExecutableLease | undefined
    try {
      return await this.withBoundCwd(cwdContext, async (cwd) => {
        acquired = await this.findLoading(path, cwdContext, cwd, signal, (options) =>
          withPendingContent(this.engine, this.lazyPaths, signal, Errno.ECANCELED, () =>
            this.engine.acquireExecutableLease(path, this.caller, options),
          ),
        )
        return acquired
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
    const probe = await this.withBoundCwd(cwdContext, (cwd) =>
      this.findLoading(path, cwdContext, cwd, signal, (options) =>
        this.engine.probeExecutable(path, this.caller, options),
      ),
    )
    return probe ? serializeExecutableProbe(probe) : undefined
  }

  async releaseAll(attempt: (op: () => Promise<unknown>) => Promise<void>): Promise<void> {
    for (const [leaseId, lease] of Array.from(this.leases)) {
      this.leases.delete(leaseId)
      await attempt(() => lease.release())
    }
  }
}
