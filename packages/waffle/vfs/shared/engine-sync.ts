import { lostWrites, SyncCaller, type DriverAttachment, type MountNode } from "../engine-helpers.js"
import { throwFailures } from "./failures.js"
import type { CommitReceipt, FilesystemDriver, SyncResult, VolumeId } from "../types.js"

/** Resident unfrozen block count sampled on the volume chain when a buffered write succeeded. */
export interface AcceptedWritePressure {
  readonly epoch: Promise<CommitReceipt>
  readonly unfrozenBlocks: number
}

export type DriverChangeListener = (
  driver: FilesystemDriver,
  mayFreeRoom: boolean,
  writePressure?: AcceptedWritePressure,
) => void

/** Tracks namespace-invalidation and per-driver mutation listeners for `VfsEngine`. */
export class EngineChangeHub {
  private readonly namespaceListeners = new Set<() => void>()
  private readonly driverChangeListeners = new Set<DriverChangeListener>()

  get hasDriverChangeListeners(): boolean {
    return this.driverChangeListeners.size > 0
  }

  onNamespaceChange(listener: () => void): () => void {
    this.namespaceListeners.add(listener)
    return () => {
      this.namespaceListeners.delete(listener)
    }
  }

  onDriverChange(listener: DriverChangeListener): () => void {
    this.driverChangeListeners.add(listener)
    return () => {
      this.driverChangeListeners.delete(listener)
    }
  }

  notifyNamespaceChange(): void {
    for (const listener of this.namespaceListeners) {
      try {
        listener()
      } catch {
        // Keep delivering invalidations after a listener fails.
      }
    }
  }

  notifyDriverChange(
    driver: FilesystemDriver,
    mayFreeRoom: boolean,
    writePressure?: AcceptedWritePressure,
  ): void {
    for (const listener of this.driverChangeListeners) {
      try {
        listener(driver, mayFreeRoom, writePressure)
      } catch {
        // Keep delivering driver change signals after a listener fails.
      }
    }
  }
}

export interface EngineSyncHost {
  readonly driverAttachments: WeakMap<FilesystemDriver, DriverAttachment>
  readonly attachedDrivers: Set<DriverAttachment>
  readonly mounts: ReadonlyMap<string, MountNode>
  emitWatchDurable(driver: FilesystemDriver, receipt: CommitReceipt): Promise<void>
}

/**
 * Sync every filesystem in use, also one unmounted while something still holds it open. One that
 * fails does not keep the others from being saved.
 */
export async function syncAllAttachedDrivers(
  host: EngineSyncHost,
  caller: SyncCaller,
): Promise<readonly SyncResult[]> {
  const results: SyncResult[] = []
  const failures: unknown[] = []
  // Taken at once: a volume released while others sync may fail its last commit meanwhile.
  for (const attachment of Array.from(host.attachedDrivers)) {
    try {
      const result = await syncAttachedDriver(host, attachment, caller)
      if (result) results.push(result)
    } catch (error) {
      failures.push(error)
    }
  }
  throwFailures(failures, "Sync failed")
  return results
}

/**
 * Sync one attached driver through its existing attachment sync and watch path, without looking up
 * a replacement by `volumeId`.
 */
export async function syncSingleAttachedDriver(
  host: EngineSyncHost,
  driver: FilesystemDriver,
  caller: SyncCaller,
): Promise<SyncResult | undefined> {
  const attachment = host.driverAttachments.get(driver)
  if (!attachment || !host.attachedDrivers.has(attachment)) return undefined
  return syncAttachedDriver(host, attachment, caller)
}

/**
 * Save one accepted working epoch on the original attached driver and publish its durable watch
 * watermark. Returns `undefined` if the driver detached/released or the epoch already retired.
 */
export async function syncAttachedDriverEpoch(
  host: EngineSyncHost,
  driver: FilesystemDriver,
  targetEpoch: Promise<CommitReceipt>,
): Promise<CommitReceipt | undefined> {
  const attachment = host.driverAttachments.get(driver)
  if (!attachment || !host.attachedDrivers.has(attachment) || attachment.release) return undefined
  const receipt = await driver.syncAcceptedEpoch?.(targetEpoch)
  if (!receipt) return undefined
  await host.emitWatchDurable(driver, receipt)
  return receipt
}

/** Notify durable commit receipt to watchers on mounts matching `volumeId`. */
export async function notifyVolumeDurableCommit(
  host: EngineSyncHost,
  volumeId: VolumeId,
  receipt: CommitReceipt,
): Promise<void> {
  const seen = new Set<FilesystemDriver>()
  for (const mount of host.mounts.values()) {
    if (mount.driver.volumeId !== volumeId || seen.has(mount.driver)) continue
    seen.add(mount.driver)
    await host.emitWatchDurable(mount.driver, receipt)
  }
}

async function syncAttachedDriver(
  host: EngineSyncHost,
  attachment: DriverAttachment,
  caller: SyncCaller,
): Promise<SyncResult | undefined> {
  if (attachment.release) return hearDriverLastCommit(host, attachment, caller)
  const { driver } = attachment
  const result = await driver.sync(BigInt(Number.MAX_SAFE_INTEGER))
  if (result.kind === "durable") await host.emitWatchDurable(driver, result)
  return result
}

async function hearDriverLastCommit(
  host: EngineSyncHost,
  attachment: DriverAttachment,
  caller: SyncCaller,
): Promise<undefined> {
  if (caller === SyncCaller.KERNEL) return
  const lost = await lostWrites(attachment.driver)
  if (lost.length > 0 && caller === SyncCaller.PAGE) host.attachedDrivers.delete(attachment)
  throwFailures(lost, "Last commit failed")
}
