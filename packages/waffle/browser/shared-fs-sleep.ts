import { FilesystemError } from "../core/filesystem.js"
import { MessageChannelConstructor } from "../proc/intrinsics/host.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../vfs/errno.js"
import {
  beginLaneAttach,
  createSpawnedVfsIdentity,
  fsErrno,
  isVfsTemplateRevoked,
  revokeVfsIdentity,
  type VfsIdentity,
  type VfsIdentityBackings,
} from "../vfs/runtime-bridge.js"
import type { WakeLaneKey } from "../vfs/worker/protocol.js"
import type { ParkHoldHandle } from "../vfs/worker/park-registry.js"
import { RollbackError } from "./rollback-error.js"
import type { ContextLaneRecycler, SharedFsSuccessorHost } from "./shared-fs-lanes.js"

export interface SleepBinding {
  detach(identity: VfsIdentity, unmapped: boolean): Promise<DormantFilesystemIdentity>
  attach(
    dormant: DormantFilesystemIdentity,
    wakeEpoch: number,
    park?: ParkHoldHandle,
  ): Promise<WakeLane>
}

// The broker receives a facade, not the SharedFilesystem object. Authenticate each lane by
// the exact issued identity, then transfer the binding to its opaque dormant successor.
const bindings = new WeakMap<VfsIdentity | DormantFilesystemIdentity, SleepBinding>()

export function bindSleepLanes(identity: VfsIdentity, binding: SleepBinding): void {
  bindings.set(identity, binding)
}

export async function detachSleepContext(
  identity: VfsIdentity,
  unmapped: boolean,
): Promise<DormantFilesystemIdentity> {
  const binding = bindings.get(identity)
  if (!binding) throw new VfsErrnoError(Errno.ECANCELED, "Missing sleep lane")
  bindings.delete(identity)
  const dormant = await binding.detach(identity, unmapped)
  if (unmapped) bindings.set(dormant, binding)
  return dormant
}

export async function attachWakeLane(
  dormant: DormantFilesystemIdentity,
  wakeEpoch: number,
  park?: ParkHoldHandle,
): Promise<WakeLane> {
  const binding = bindings.get(dormant)
  if (!binding) {
    park?.release()
    throw new VfsErrnoError(Errno.ECANCELED, "Missing dormant lane")
  }
  const result = await binding.attach(dormant, wakeEpoch, park)
  bindSleepLanes(result.identity, binding)
  return result
}

export interface DormantFilesystemIdentity extends Pick<
  VfsIdentity,
  "contextKey" | "ownerEpoch" | "caller" | "machineId"
> {
  readonly expectedIncarnation: bigint
}

interface WakeLane {
  readonly identity: VfsIdentity
  rollback(unmapped: boolean): Promise<void>
}

/** A detached image grants one wake at a time. No page-side proof or retry token holds its SABs. */
export class SharedFsSleepLanes {
  private readonly dormant = new WeakSet<DormantFilesystemIdentity>()

  constructor(
    private readonly fs: SharedFsSuccessorHost,
    private readonly backings: () => VfsIdentityBackings | undefined,
    private readonly recycle: ContextLaneRecycler,
  ) {}

  /** Caller has joined the physical stop and dropped other page mappings, including the router. */
  async detach(identity: VfsIdentity, unmapped: boolean): Promise<DormantFilesystemIdentity> {
    const { contextKey, ownerEpoch, caller, machineId, laneId } = identity
    if (this.fs.lanes.get(laneId)?.contextKey !== contextKey) {
      throw new VfsErrnoError(Errno.ECANCELED, "Process has no current filesystem lane")
    }
    this.forget(identity)
    const expectedIncarnation = await this.settle(
      contextKey,
      laneId,
      unmapped,
      this.fs.host().detachSleepContext(contextKey, laneId),
    )
    const dormant = {
      contextKey,
      ownerEpoch,
      caller,
      expectedIncarnation: expectedIncarnation ?? 0n,
      ...(machineId !== undefined ? { machineId } : {}),
    }
    if (unmapped && expectedIncarnation !== undefined) this.dormant.add(dormant)
    return dormant
  }

  async attach(
    template: VfsIdentity,
    dormant: DormantFilesystemIdentity,
    wakeEpoch: number,
    park?: ParkHoldHandle,
  ): Promise<WakeLane> {
    if (!Number.isSafeInteger(wakeEpoch) || wakeEpoch <= 0) {
      park?.release()
      throw new VfsErrnoError(Errno.EINVAL, "Invalid wake epoch")
    }
    if (
      this.fs.isDisposed() ||
      !this.fs.host().accepting ||
      isVfsTemplateRevoked(template) ||
      !this.dormant.delete(dormant)
    ) {
      park?.release()
      throw new VfsErrnoError(Errno.ECANCELED, "Filesystem context cannot wake")
    }
    const { contextKey, expectedIncarnation } = dormant
    let identity: VfsIdentity
    let channel: MessageChannel | undefined
    try {
      channel = new MessageChannelConstructor()
      identity = this.fs.chargeLane(
        createSpawnedVfsIdentity(template, contextKey, dormant.caller, this.backings()),
      )
    } catch (error) {
      channel?.port1.close()
      channel?.port2.close()
      park?.release()
      this.dormant.add(dormant)
      throw error
    }
    const { laneId, sab, slotTable } = identity
    const key = { contextKey, expectedIncarnation, wakeEpoch, laneId }
    this.fs.lanes.set(laneId, identity)
    this.fs.staged.stage(laneId, channel.port2)
    try {
      const generation = beginLaneAttach(sab)
      const parkSab = this.fs.postingPark(contextKey, laneId, park)
      this.fs.postingLane(identity)
      const { eventNotifySlot } = await this.fs.host().attachWakeLane({
        ...key,
        sab,
        slotTable,
        generation,
        doorbellPort: channel.port1,
        park: parkSab,
        rootPid: this.fs.rootOf(contextKey),
      })
      this.fs.staged.setEventNotifySlot(laneId, eventNotifySlot)
      return { identity, rollback: this.rollbackFor(dormant, key) }
    } catch (error) {
      channel.port1.close()
      const refusal = isVfsErrnoError(error)
        ? new FilesystemError(fsErrno(error), error.message)
        : error
      await this.rollback(dormant, key, true).catch((cleanup: unknown) => {
        throw new RollbackError(refusal, cleanup)
      })
      throw refusal
    }
  }

  private rollbackFor(dormant: DormantFilesystemIdentity, key: WakeLaneKey): WakeLane["rollback"] {
    let pending: Promise<void> | undefined
    return (unmapped) => (pending ??= this.fs.track(this.rollback(dormant, key, unmapped)))
  }

  private async rollback(
    dormant: DormantFilesystemIdentity,
    key: WakeLaneKey,
    unmapped: boolean,
  ): Promise<void> {
    const identity = this.fs.lanes.get(key.laneId)
    // Disposal clears the page's views after kernel exit. A later physical guest proof
    // must still settle its own attachment, even when there is no kernel left to ask.
    if (this.fs.isKernelStopped()) {
      if (identity) this.forget(identity)
      if (this.fs.charges.get(key.contextKey)?.currentAttachment?.attachmentId !== key.laneId)
        return
      return this.settle(key.contextKey, key.laneId, unmapped, Promise.resolve())
    }
    if (!identity) return
    this.forget(identity)
    await this.settle(key.contextKey, key.laneId, unmapped, this.fs.host().rollbackWakeLane(key))
    if (unmapped) this.dormant.add(dormant)
  }

  private forget(identity: VfsIdentity): void {
    revokeVfsIdentity(identity)
    this.fs.lanes.delete(identity.laneId)
    this.fs.staged.drop(identity.laneId)
  }

  /**
   * A lost kernel answers nothing more. Its exit proof then returns what an unmapped image held,
   * as for a program that ends awake, and the result is undefined.
   */
  private async settle<T>(
    contextKey: number,
    laneId: number,
    unmapped: boolean,
    kernel: Promise<T>,
  ): Promise<T | undefined> {
    try {
      const result = await kernel
      this.release(contextKey, laneId, unmapped)
      return result
    } catch (error) {
      if (this.fs.isKernelStopped()) this.release(contextKey, laneId, unmapped)
      else if (unmapped && this.fs.isOwnershipLost())
        this.fs.releaseChargeOnKernel(this.fs.charges.get(contextKey), () =>
          this.release(contextKey, laneId, true),
        )
      else this.abandon(contextKey, laneId)
      if (!unmapped || !this.fs.isOwnershipLost()) throw error
      return undefined
    }
  }

  private release(contextKey: number, laneId: number, unmapped: boolean): void {
    this.fs.parks.releaseForLane(laneId)
    if (!unmapped) return this.abandon(contextKey, laneId)
    this.fs.charges.settleSleepDetach(contextKey, laneId, true, this.recycle)
  }

  private abandon(contextKey: number, laneId: number): void {
    this.fs.unproven()
    this.fs.charges.settleSleepDetach(contextKey, laneId, false)
  }
}
