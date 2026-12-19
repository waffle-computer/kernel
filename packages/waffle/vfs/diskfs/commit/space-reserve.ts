import { BLOCK_SIZE } from "../../types.js"
import type { ExtentDisk } from "../disk.js"
import { isNoSpace } from "./failed-commit.js"

/** Room each volume holds back, so that deleting a saved file frees its space on a full site. */
export const RESERVE_BYTES = 16 * 1024 * 1024
/** Where there is less room, the reserve takes what there is in steps down to this. */
const SMALLEST_STEP_BYTES = 64 * 1024

type Hold = NonNullable<ExtentDisk["holdReserve"]>

/**
 * Storage a volume keeps aside for the commits that free space. `CommitRoom` decides which those are.
 *
 * The browser offers no way to reserve quota, so this is a file of nothing that can be emptied, like
 * the ballast file that CockroachDB keeps.
 */
export class SpaceReserve {
  /** Bytes held. Undefined until asked: an earlier mount may have left the file. */
  private held: number | undefined

  private constructor(private readonly resize: Hold) {}

  /** Only storage that shares its room with others has any to hold back. */
  static of(disk: ExtentDisk): SpaceReserve | undefined {
    return disk.holdReserve && new SpaceReserve(disk.holdReserve.bind(disk))
  }

  /** Whether `take` could still hold more. */
  get wanting(): boolean {
    return this.held === undefined || this.short
  }

  /** The site had no room for all of it, or it was given back. */
  get short(): boolean {
    return this.held !== undefined && this.held < RESERVE_BYTES
  }

  async blocks(): Promise<number> {
    if (this.held === undefined) await this.take()
    return (this.held ?? 0) / BLOCK_SIZE
  }

  /** Hold as much as there is room for, up to the whole reserve. Answers whether that is more. */
  async take(): Promise<boolean> {
    this.held ??= await this.resize()
    if (!this.short) return false
    if (await this.hold(RESERVE_BYTES)) return true
    let held = this.held + SMALLEST_STEP_BYTES
    // A site that stays full hears no more than these two requests.
    if (held > RESERVE_BYTES || !(await this.hold(held))) return false
    for (let step = RESERVE_BYTES / 2; step >= SMALLEST_STEP_BYTES; step /= 2) {
      if (held + step <= RESERVE_BYTES && (await this.hold(held + step))) held += step
    }
    return true
  }

  /** Hold `blocks` again after `keepOnly`. Answers whether there was room for all of them. */
  async restore(blocks: number): Promise<boolean> {
    return (await this.blocks()) >= blocks || this.hold(blocks * BLOCK_SIZE)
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

  /** Whether the disk now holds `bytes`. No room is an answer; any other failure ends the attempt. */
  private async hold(bytes: number): Promise<boolean> {
    try {
      this.held = await this.resize(bytes)
    } catch (error) {
      if (isNoSpace(error)) return false
      throw error
    }
    return true
  }
}
