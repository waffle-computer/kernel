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
 * Check that the storage of every OPFS volume among the mounted `disks` is still its own, and
 * answer whether all of them could tell. A volume whose storage is gone reports the loss to the
 * page itself.
 */
export async function checkDisks(disks: readonly MountedDiskHandle[]): Promise<boolean> {
  const answers = await Promise.all(disks.map(({ parkable }) => parkable?.disk.check() ?? true))
  return answers.every(Boolean)
}

/**
 * Close an unmounted disk once its last reference releases the driver. Resolves with every reason
 * writes the volume acknowledged may be unsaved, or its transport unstopped; never rejects.
 */
export async function closeUnmountedDisk(disk: MountedDiskHandle): Promise<readonly unknown[]> {
  const failures = await disk.driver.whenReleased()
  return disk.closeDisk().then(
    () => failures,
    (error: unknown) => failures.concat([error]),
  )
}

/** Whether an unmount rejected with `error` because releasing the volume's driver did. */
export async function releaseRejectedWith(driver: DiskfsDriver, error: unknown): Promise<boolean> {
  if (!driver.isReleased) return false
  return driver.release().then(
    () => false,
    (rejection: unknown) => rejection === error,
  )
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
