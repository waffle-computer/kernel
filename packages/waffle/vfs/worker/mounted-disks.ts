import type { DiskfsDriver } from "../diskfs/engine.js"
import type { ParkableVolume } from "../ownership/storage-park.js"

/** A workspace disk under its exclusive lock, and how to close it and its I/O transport. */
export interface MountedDiskHandle {
  readonly driver: DiskfsDriver
  readonly closeDisk: () => Promise<void>
  /** End the disk's handoff waits for good; disposal calls it before it syncs and closes. */
  readonly abortHandoff?: () => void
  /** An OPFS volume that can let go of its storage while it stays mounted. */
  readonly parkable?: ParkableVolume | undefined
}

/**
 * Close an unmounted disk once its last reference releases the driver. Resolves with every reason
 * writes the volume acknowledged may be unsaved, or its transport unstopped; never rejects.
 */
export async function closeUnmountedDisk(disk: MountedDiskHandle): Promise<readonly unknown[]> {
  const failures: unknown[] = []
  const fail = (error: unknown) => failures.push(error)
  await disk.driver.whenReleased()
  await disk.driver.release().catch(fail)
  if (disk.driver.releaseFault) fail(disk.driver.releaseFault)
  await disk.closeDisk().catch(fail)
  return failures
}

/** Throw a lone failure as it is and several as one error; return when there are none. */
export function throwFailures(failures: readonly unknown[], message: string): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, message)
}

/**
 * Close every disk a kernel still owns: mounted ones (removed from `mounted` as each closes) and
 * those a detached reference still holds. Each driver's release commits and drains its admitted
 * work and closes the disk, then the transport closes and the workspace lock goes. Every disk
 * closes even when one fails. Returns the mounted disks' failures for the caller to report;
 * `closeUnmountedDisk` has the others'.
 */
export async function closeDisks(
  mounted: MountedDiskHandle[],
  retiring: ReadonlyMap<MountedDiskHandle, Promise<unknown>>,
): Promise<unknown[]> {
  const failures: unknown[] = []
  const fail = (error: unknown) => failures.push(error)
  // A failed release still closed its disk; closing the transport frees the workspace lock.
  for (const disk of mounted.toReversed()) {
    await disk.driver.release().catch(fail)
    await disk.closeDisk().catch(fail)
    const index = mounted.indexOf(disk)
    if (index !== -1) mounted.splice(index, 1)
  }
  for (const [disk, retired] of Array.from(retiring)) {
    await disk.driver.release().catch(() => {})
    await retired
  }
  return failures
}
