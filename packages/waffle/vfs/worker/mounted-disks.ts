import type { DiskfsDriver } from "../diskfs/engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { ParkableVolume } from "../ownership/storage-park.js"
import { throwFailures, workspaceFailure } from "../shared/failures.js"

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
async function closeUnmountedDisk(disk: MountedDiskHandle): Promise<readonly unknown[]> {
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
async function closeDisks(closing: ReadonlyMap<MountedDiskHandle, Promise<void>>): Promise<void> {
  const closes = Array.from(closing, async ([disk, closed]) => {
    await disk.driver.release().catch(() => {})
    await closed
  })
  await Promise.all(closes)
}

/** The volumes that lost their last mount: each one's closing, and what failed as it closed. */
export class ClosingDisks {
  /** Unmounted volumes a detached reference still holds, each with the retirement closing it. */
  private readonly retiringDisks = new Map<MountedDiskHandle, Promise<void>>()
  /**
   * What failed as each unmounted volume closed. A closing volume has an empty record that keeps
   * its place, so `dispose` reports those left in order, whichever closed first. An unmount that
   * tells its caller takes the volume's whole record.
   */
  private readonly closeFailures = new Map<MountedDiskHandle, readonly unknown[]>()

  constructor(private readonly onClosed: (disk: MountedDiskHandle) => void) {}

  /** The volumes that are not closed yet. */
  retiring(): MountedDiskHandle[] {
    return Array.from(this.retiringDisks.keys())
  }

  /** The volume closes once its last reference releases the driver; what fails is recorded. */
  start(mounted: MountedDiskHandle): void {
    this.closeFailures.set(mounted, [])
    this.retiringDisks.set(mounted, this.closeUnmounted(mounted))
  }

  /**
   * Close every volume, those in `mountedDisks` and those held by a detached reference;
   * what fails is recorded. Each release is the volume's final commit. A parked one committed at its park and writes no more.
   */
  async closeAll(mountedDisks: readonly MountedDiskHandle[]): Promise<void> {
    for (const mounted of mountedDisks) this.start(mounted)
    await closeDisks(this.retiringDisks)
  }

  /** Never rejects. A disposal finds the failures recorded or the volume still retiring. */
  private async closeUnmounted(mounted: MountedDiskHandle): Promise<void> {
    const failures = await closeUnmountedDisk(mounted)
    if (failures.length > 0) this.closeFailures.set(mounted, failures)
    else this.closeFailures.delete(mounted)
    this.retiringDisks.delete(mounted)
    this.onClosed(mounted)
  }

  /**
   * Wait for an unmounted volume to close, and reject with what failed, taking its record. Returns
   * at once while a reference still holds the volume: nobody may ever drop it.
   */
  async report(mounted: MountedDiskHandle): Promise<void> {
    if (!mounted.driver.isReleased) return
    await this.retiringDisks.get(mounted)
    const failures = this.closeFailures.get(mounted) ?? []
    this.closeFailures.delete(mounted)
    throwFailures(failures, "Volume close failed")
  }

  /** What failed for each volume nobody was told about, one error per workspace. */
  failures(): VfsErrnoError[] {
    return Array.from(this.closeFailures, ([{ workspace }, causes]) =>
      workspaceFailure(workspace, causes),
    )
  }

  forgetFailures(): void {
    this.closeFailures.clear()
  }
}
