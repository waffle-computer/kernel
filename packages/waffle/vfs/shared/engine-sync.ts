import { lostWrites, SyncCaller, type DriverAttachment } from "../engine-helpers.js"
import { throwFailures } from "./failures.js"
import type { CommitReceipt, FilesystemDriver, SyncResult } from "../types.js"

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
 * Save one accepted working epoch on the original attached driver and queue its durable watch
 * watermark, as a background sync does. Returns `undefined` if the driver detached/released or the
 * epoch already retired.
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
  queueWatchDurable(host, driver, receipt)
  return receipt
}

/**
 * Tell the volume's watches that a background commit landed, in order after the changes already
 * queued, without waiting for them. A directory operation stuck on another volume can hold that
 * queue, and the volume's next background save must not wait for it. A caller who asked for a sync
 * does wait: the event has been sent when its sync resolves. Nobody hears of a background save
 * here, so a failed event is logged.
 */
function queueWatchDurable(
  host: EngineSyncHost,
  driver: FilesystemDriver,
  receipt: CommitReceipt,
): void {
  host.emitWatchDurable(driver, receipt).catch((error: unknown) => {
    console.error("Durable watch event failed", error)
  })
}

async function syncAttachedDriver(
  host: EngineSyncHost,
  attachment: DriverAttachment,
  caller: SyncCaller,
): Promise<SyncResult | undefined> {
  if (attachment.release) return hearDriverLastCommit(host, attachment, caller)
  const { driver } = attachment
  const result =
    caller === SyncCaller.KERNEL && driver.syncBackground
      ? await driver.syncBackground()
      : await driver.sync(BigInt(Number.MAX_SAFE_INTEGER))
  if (result?.kind !== "durable") return result
  if (caller === SyncCaller.KERNEL) queueWatchDurable(host, driver, result)
  else await host.emitWatchDurable(driver, result)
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
