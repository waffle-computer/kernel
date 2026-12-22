import type { DiskfsDriver } from "../diskfs/engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { ParkableVolume } from "../ownership/storage-park.js"

/** A workspace disk under its exclusive lock, and how to close it and its I/O transport. */
export interface MountedDiskHandle {
  readonly workspace: string
  readonly driver: DiskfsDriver
  readonly closeDisk: () => Promise<void>
  /** End the disk's handoff waits for good; disposal calls it before it syncs and closes. */
  readonly abortHandoff?: () => void
  /** An OPFS volume that can let go of its storage while it stays mounted. */
  readonly parkable?: ParkableVolume | undefined
}

/**
 * Read that the storage of every OPFS volume among the mounted `disks` is still its own. Rejects
 * when one could not be read, or there is none. A volume whose storage is gone also reports the
 * loss to the page itself.
 */
export async function checkDisks(disks: readonly MountedDiskHandle[]): Promise<void> {
  const volumes = disks.flatMap(({ parkable }) => parkable ?? [])
  if (volumes.length === 0) throw new VfsErrnoError(Errno.ENODEV, "No OPFS volume is mounted")
  await Promise.all(volumes.map(({ disk }) => disk.check()))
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
 * Close disks whose close `closeUnmountedDisk` already waits for, whatever still refers to them.
 * Each driver's release commits and drains its admitted work and closes the disk, then the
 * transport closes and the workspace lock goes. Every disk closes even when one fails;
 * `closeUnmountedDisk` has what failed.
 *
 * All close at once, so a stuck disk cannot keep another from its last commit. Each has its own
 * files, I/O Worker and lock, and a release never touches the disk its volume is mounted on.
 */
export async function closeDisks(
  closing: ReadonlyMap<MountedDiskHandle, Promise<void>>,
): Promise<void> {
  const closes = Array.from(closing, async ([disk, closed]) => {
    await disk.driver.release().catch(() => {})
    await closed
  })
  await Promise.all(closes)
}
