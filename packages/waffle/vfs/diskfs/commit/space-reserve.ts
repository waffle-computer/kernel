import { ReserveGrowthError } from "../reserve-file.js"
import { BLOCK_SIZE } from "../../types.js"
import type { ExtentDisk } from "../disk.js"
import { isNoSpace } from "./failed-commit.js"

/** Room each volume holds back, so that deleting a saved file frees its space on a full site. */
export const RESERVE_BYTES = 16 * 1024 * 1024
/** Where there is less room, the reserve takes what there is in steps down to this. */
const SMALLEST_STEP_BYTES = 64 * 1024

/**
 * Storage a volume keeps aside for the commits that free space. `CommitRoom` decides which those are.
 *
 * The browser offers no way to reserve quota, so this is a file of nothing that can be emptied, like
 * the ballast file that CockroachDB keeps.
 */
export class SpaceReserve {
  /** Bytes held. Undefined until asked, since an earlier mount may have left some, or if unavailable. */
  private held: number | undefined
  /** The disk failed to answer for another reason than a lack of room. `take` asks it again. */
  private failed = false

  private constructor(private readonly disk: ExtentDisk) {}

  /** Only storage that shares its room with others has any to hold back. */
  static of(disk: ExtentDisk): SpaceReserve | undefined {
    return disk.holdReserve && new SpaceReserve(disk)
  }

  /** Whether `take` could still hold more. */
  get wanting(): boolean {
    return this.held === undefined || this.short
  }

  /** Whether the disk failed to answer, and nobody asked again since. */
  get unavailable(): boolean {
    return this.failed
  }

  /** The site had no room for all of it, or it was given back. */
  get short(): boolean {
    return this.held !== undefined && this.held < RESERVE_BYTES
  }

  /** How much is held. Undefined while the disk does not say. */
  async blocks(): Promise<number | undefined> {
    if (this.held === undefined && !this.failed) await this.take()
    return this.held === undefined ? undefined : this.held / BLOCK_SIZE
  }

  /** Hold as much as there is room for, up to the whole reserve. Answers whether that is more. */
  async take(): Promise<boolean> {
    if (this.held !== undefined) return this.topUp(this.held)
    // The first measurement and any growth to the target share one acquisition.
    try {
      const before = await this.disk.holdReserve!({ atLeast: RESERVE_BYTES })
      this.held = Math.max(before, RESERVE_BYTES)
      this.failed = false
      return before < RESERVE_BYTES
    } catch (error) {
      if (!(error instanceof ReserveGrowthError)) {
        this.refused(error)
        return this.held === undefined ? false : this.topUp(this.held)
      }
      // A successful measurement clears an earlier failure, even if growth hit quota.
      this.held = error.before
      this.failed = false
      this.refused(error.cause)
      if (this.failed) await this.request()
      return this.takePart(error.before)
    }
  }

  private async topUp(before: number): Promise<boolean> {
    if (before >= RESERVE_BYTES) return false
    return (await this.hold(RESERVE_BYTES)) || this.takePart(before)
  }

  private async takePart(before: number): Promise<boolean> {
    let held = before + SMALLEST_STEP_BYTES
    // A site that stays full hears no more than these two requests.
    if (held > RESERVE_BYTES || !(await this.hold(held))) return false
    for (let step = RESERVE_BYTES / 2; step >= SMALLEST_STEP_BYTES; step /= 2) {
      if (held + step <= RESERVE_BYTES && (await this.hold(held + step))) held += step
    }
    return true
  }

  /** Hold `blocks` again after `keepOnly`. Answers whether there was room for all of them. */
  async restore(blocks: number): Promise<boolean> {
    return ((await this.blocks()) ?? 0) >= blocks || this.hold(blocks * BLOCK_SIZE)
  }

  /** Whether the site has room for `blocks` more. They are then held as well, until `keepOnly`. */
  alsoHolds(blocks: number): Promise<boolean> {
    return this.hold((this.held ?? 0) + blocks * BLOCK_SIZE)
  }

  /** Give back what is held beyond `blocks`. */
  async keepOnly(blocks: number): Promise<void> {
    const bytes = blocks * BLOCK_SIZE
    if ((this.held ?? 0) > bytes) await this.hold(bytes)
  }

  /** Whether the disk now holds `bytes`. */
  private async hold(bytes: number): Promise<boolean> {
    if (this.held === undefined) return false
    if (await this.request(bytes)) return true
    // A refused extension can report an I/O error. Check what the file still holds before
    // disabling the reserve, or a later delete cannot use the space we already set aside.
    if (this.failed) await this.request()
    return false
  }

  /**
   * A failure confined to the reserve leaves the other files usable. A request can also be the
   * first write to the volume's own metadata. Preserve that failure instead of retrying a broken disk.
   */
  private async request(bytes?: number): Promise<boolean> {
    try {
      this.held = await this.disk.holdReserve!(bytes)
      this.failed = false
      return true
    } catch (error) {
      this.refused(error)
      return false
    }
  }

  private refused(error: unknown): void {
    if (!this.disk.faulted && isNoSpace(error)) {
      this.held ??= 0
      return
    }
    this.held = undefined
    this.failed = true
    if (this.disk.faulted) throw error
  }
}
