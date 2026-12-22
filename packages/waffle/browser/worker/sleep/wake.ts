import { isSnapshotEndpoint, refuseUnmappableEndpoint } from "../../../core/descriptor-adopt.js"
import type { Wasi } from "../../../core/wasi.js"
import type { VfsRuntimeClient } from "../../../vfs/runtime-bridge.js"
import { arrayAppend } from "../../../proc/intrinsics/core.js"
import { EAGAIN, ENOMEM } from "../../../core/control/errno.js"
import { isFailedAllocation } from "../../../proc/intrinsics/host.js"
import { describeWorkerError } from "../completion.js"
import { ExecutableFormatError } from "../../../proc/start-failure.js"
import type { RuntimeWorkerHost, RuntimeWorkerRequest, SleepRestoreSource } from "../contracts.js"
import { WorkerMessageType } from "../message-types.js"

export function privateSleepImage(req: RuntimeWorkerRequest): boolean {
  return (
    !req.sharedMemory &&
    !req.threaded &&
    !req.threadEntry &&
    !req.memoryGroup &&
    !req.copyControl &&
    !req.graphics &&
    !req.network
  )
}

/** Covers bootstrap failures even before the continuation and its bindings have loaded. */
export class HiddenWake {
  private granted = false
  private errno?: number

  constructor(readonly source: SleepRestoreSource) {}

  get hidden(): boolean {
    return !this.granted
  }

  grant(): void {
    this.granted = true
  }

  validate(req: RuntimeWorkerRequest): void {
    if (!privateSleepImage(req)) throw new ExecutableFormatError("invalid sleep restore image")
  }

  /** Before the first adoption: map what the image that slept mapped. */
  restoreDescriptions(wasi: Wasi): void {
    const { descriptions } = this.source.snapshot
    if (descriptions) wasi.descriptors.restoreDescriptions(descriptions)
  }

  /** A failed relay description normally leaves an opaque stream. That cannot replace an open
   * terminal on wake. Validate every live grant while the owner can still roll back. */
  rebind(fs: VfsRuntimeClient, wasi: Wasi): readonly number[] {
    if (!fs.client.settleAttachSync()) throw new ExecutableFormatError("wake lane lost")
    const slots = fs.client.listSlots()
    const inherited: number[] = []
    for (let index = 0; index < slots.length; index++) {
      const fd = slots[index]!
      const entry = wasi.descriptors.get(fd)
      if (!entry) throw new ExecutableFormatError("wake descriptor missing")
      if (!isSnapshotEndpoint(entry.resource)) refuseUnmappableEndpoint(entry.resource)
      if (entry.preopen === undefined) arrayAppend(inherited, fd)
    }
    wasi.descriptors.finishRestoringDescriptions()
    this.source.snapshot.descriptions = undefined
    return inherited
  }

  readonly poison = (error: unknown, errno?: number): void => {
    this.errno ??= errno ?? (isFailedAllocation(error) ? ENOMEM : EAGAIN)
  }

  failed(error: unknown, post: RuntimeWorkerHost["postMessage"]): void {
    if (!this.hidden) throw error
    this.poison(error)
    post({
      type: WorkerMessageType.WAKE_FAILED,
      wake: this.source.wake,
      message: describeWorkerError(error),
      errno: this.errno!,
    })
  }
}
