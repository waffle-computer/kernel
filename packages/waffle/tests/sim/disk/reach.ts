import type { Device } from "./device.ts"
import type { Medium } from "./medium.ts"
import type { Volume } from "./tab.ts"

/** A file that ends in so many turns of the disk Worker in a row may end the mount. */
const ENDINGS_MOST = 4

/**
 * What the faults of a disk can reach. Each excuses the calls that were under way. One that refused a write also excuses
 * those after it, until something is saved without another fault. Only a flush or a read that failed may end all saving:
 * nobody can say what the first one has left, and without its tree a volume must not write any more.
 */
export class Reach {
  /** Faults and flushes until the disk Worker slept last. */
  private faults = 0
  private flushes = 0
  private others = 0
  /** So many refused writes are made up for. */
  private overcome = 0
  /** The same for everything but reads of contents. */
  private othersOvercome = 0

  constructor(
    private readonly device: Device,
    private readonly medium: Medium,
  ) {}

  slept(): void {
    this.faults = this.device.faults
    this.others = this.device.otherFaults
    this.flushes = this.medium.flushes
  }
  /** An `fsync` answered 0. When the disk was asked for that and took everything, nothing is left of the faults before. */
  saved(): void {
    const { device, medium } = this
    if (medium.flushes === this.flushes) return
    if (device.faults === this.faults) this.overcome = device.refusedWrites
    if (device.otherFaults === this.others) this.othersOvercome = this.others
  }
  /** Whether an `fsync` can fail for anything else than contents that the device does not give. */
  hasOtherReason(volume: Volume): boolean {
    return this.device.otherFaults > this.othersOvercome || this.hasLostFile(volume)
  }

  /** Whether one of them explains that something fails. It began after so many of them, or the last time the disk Worker slept. */
  explains(volume: Volume | undefined, since = this.faults): boolean {
    const { faults, refusedWrites, isHurt } = this.device
    if (faults > since || refusedWrites > this.overcome) return true
    if (!volume) return false
    return (isHurt && volume.hasFailed) || this.hasLostFile(volume)
  }
  /** The file has ended again and again, and that was the end of the mount. */
  hasLostFile(volume: Volume): boolean {
    return this.device.endings >= ENDINGS_MOST && volume.isBroken
  }
  /** Whether it goes on saving, or has a reason not to. A write that was refused is none: the disk may have room again. */
  isSaving(volume: Volume): boolean {
    return !volume.hasFailed || this.device.isHurt
  }
}
