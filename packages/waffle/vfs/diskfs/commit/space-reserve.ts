import { BLOCK_SIZE } from "../../types.js"
import type { ExtentDisk } from "../disk.js"
import { isNoSpace } from "./failed-commit.js"

/** Room each volume holds back, so that deleting a saved file frees its space on a full site. */
export const RESERVE_BYTES = 16 * 1024 * 1024
/** Where there is less room, the reserve takes what there is in steps down to this. */
const SMALLEST_STEP_BYTES = 64 * 1024
/**
 * Room for the tree pages one commit writes anew. The reserve lends this on top of what deletes free,
 * and keeps as much back for the commits of the collection that follows.
 */
const TREE_PAGES_BYTES = 64 * BLOCK_SIZE
/** Waiting data may take the room for tree pages too. Below this the reserve lends none for them. */
const KEPT_BYTES = RESERVE_BYTES / 2

/**
 * Storage a volume keeps aside for the commit after a delete.
 *
 * A saved file gives its space back only once a commit without it has landed. While other writes
 * wait for space, that commit has to carry them too, since a commit saves the whole tree: on a full
 * site it finds no room, and the delete frees nothing. The volume then lends that one commit as much
 * of the reserve as the delete will free, collects and takes the reserve back, all before any new
 * write. Were it to lend more, every small delete would let that much new data use the reserve up.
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

  /** Hold as much as there is room for, up to the whole reserve. Answers whether that is more. */
  async take(): Promise<boolean> {
    const before = this.held ?? 0
    let held = before
    if (held < RESERVE_BYTES && (await this.hold(RESERVE_BYTES))) held = RESERVE_BYTES
    for (let step = RESERVE_BYTES / 2; step >= SMALLEST_STEP_BYTES; step /= 2) {
      if (held + step <= RESERVE_BYTES && (await this.hold(held + step))) held += step
    }
    this.held = held
    return held > before
  }

  /** Give room back for one commit that frees `bytes`. Answers whether there was any to give. */
  async lend(bytes: number): Promise<boolean> {
    if (this.held === undefined) await this.take()
    const held = this.held ?? 0
    if (held <= TREE_PAGES_BYTES) return false
    const treePages = held > KEPT_BYTES ? TREE_PAGES_BYTES : 0
    return this.hold(Math.max(TREE_PAGES_BYTES, held - bytes - treePages))
  }

  /** Give the rest back too, for a collection that is about to free more. */
  async release(): Promise<void> {
    if (this.held !== 0) await this.hold(0)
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
