import type { ExtentDisk } from "../disk.js"
import { isNoSpace } from "./failed-commit.js"

/** Room each volume holds back, so that deleting a saved file frees its space on a full site. */
export const RESERVE_BYTES = 16 * 1024 * 1024
/** Where there is less room, the reserve takes what there is in steps down to this. */
const SMALLEST_STEP_BYTES = 1024 * 1024

/**
 * Storage a volume keeps aside for the commit after a delete.
 *
 * A saved file gives its space back only once a commit without it has landed. While other writes
 * wait for space, that commit has to carry them too, since a commit saves the whole tree: on a full
 * site it finds no room, and the delete frees nothing. The volume then lends the reserve to that
 * one commit, collects what the delete freed and takes the reserve back, all before any new write.
 *
 * ZFS keeps slop space, and btrfs a global reserve, for the same reason. The browser offers no way
 * to reserve quota, so this is a file of nothing that can be emptied, like the ballast file that
 * CockroachDB keeps.
 */
export class SpaceReserve {
  /** Bytes held. Undefined until asked: an earlier mount may have left the file. */
  private held: number | undefined

  constructor(private readonly disk: Pick<ExtentDisk, "holdReserve">) {}

  /** Whether `take` could still hold more. */
  get wanting(): boolean {
    return this.disk.holdReserve !== undefined && this.held !== RESERVE_BYTES
  }

  /** Hold as much as there is room for, up to the whole reserve. */
  async take(): Promise<void> {
    let held = this.held ?? 0
    for (let step = RESERVE_BYTES; step >= SMALLEST_STEP_BYTES; step /= 2) {
      if (held + step <= RESERVE_BYTES && (await this.hold(held + step))) held += step
    }
    this.held = held
  }

  /** Give the room back for one commit. Answers whether there was any to give. */
  async lend(): Promise<boolean> {
    if (this.held === 0) return false
    return this.hold(0)
  }

  /** Whether the disk now holds `bytes`. No room is an answer; any other failure ends the attempt. */
  private async hold(bytes: number): Promise<boolean> {
    try {
      await this.disk.holdReserve?.(bytes)
    } catch (error) {
      if (isNoSpace(error)) return false
      throw error
    }
    this.held = bytes
    return this.disk.holdReserve !== undefined
  }
}
