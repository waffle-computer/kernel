import type { DiskfsDriver } from "../../../../vfs/diskfs/engine.js"
import { Errno, isVfsErrnoError } from "../../../../vfs/errno.js"
import { STAGE_FLUSH_THRESHOLD_BLOCKS } from "../../../../vfs/shared/staged-publish.js"
import { blocksInUse, type RecordedVolume } from "./recorded-volume.js"
import type { StepDisk } from "./step-disk.js"
import { DiskWitness } from "./witnesses.js"

export type Reached = (state: DiskWitness) => void

/** Where an append began. */
interface AppendStart {
  readonly written: number
  readonly used: bigint
}

/**
 * Tells what happened inside appends to stages. A long one spills: it writes its blocks early each
 * time enough of them wait. It looks only at appends that begin while nothing else is under way,
 * since later requests wait for them. Then whatever is written before the end is a spill.
 */
export class AppendWatch {
  private current: AppendStart | undefined

  constructor(
    private readonly volume: RecordedVolume,
    private readonly disk: Pick<StepDisk, "version">,
    private readonly reached: Reached,
  ) {}

  async append(...args: Parameters<DiskfsDriver["appendFileStage"]>): Promise<void> {
    const { volume, disk } = this
    if (!volume.isIdle) return volume.appendFileStage(...args)
    const start = { written: disk.version, used: blocksInUse(volume.driver) }
    this.current = start
    try {
      await volume.appendFileStage(...args)
      if (this.spillsSince(start) > 1) this.reached(DiskWitness.SPILLED_TWICE)
    } catch (error) {
      const isFull = isVfsErrnoError(error) && error.errno === Errno.ENOSPC
      if (isFull && this.spillsSince(start) > 0) this.reached(DiskWitness.FAILED_AFTER_SPILL)
      throw error
    } finally {
      this.current = undefined
    }
  }

  /** A read begins now. */
  noteRead(): void {
    const { current, disk, volume } = this
    if (!current || disk.version !== current.written) return
    if (blocksInUse(volume.driver) > current.used) this.reached(DiskWitness.READ_BEFORE_SPILL)
  }

  private spillsSince({ written }: AppendStart): number {
    return Math.floor((this.disk.version - written) / STAGE_FLUSH_THRESHOLD_BLOCKS)
  }
}
