import { CorruptDiskError } from "../../../../vfs/diskfs/format.js"
import { isVfsErrnoError } from "../../../../vfs/errno.js"
import { checkLiveVolume } from "./checker.js"
import { reasonOf } from "./image-walk.js"
import { CheckPhase, DiskProperty, type Violation } from "./properties.js"
import type { RecordedVolume } from "./recorded-volume.js"
import type { StepDisk } from "./step-disk.js"

/**
 * Compare a volume with everything it answered, while nobody changes it. Its disk may have failed
 * before, and may fail while this reads. A volume that broke shows its last saved state.
 */
export async function checkQuietVolume(
  { driver, history }: Pick<RecordedVolume, "driver" | "history">,
  disk: Pick<StepDisk, "injected" | "loss">,
): Promise<readonly Violation[]> {
  const isBroken = driver.isFaulted
  // Taking the unsaved changes back has its own turn, and this waits for it.
  if (isBroken) await driver.statfs().catch(() => undefined)
  const shown = driver.currentMutationSeq()
  const promised = isBroken
    ? history.savedThrough(driver.currentCommitSequence)
    : history.highestAnswered
  if (isBroken ? shown !== promised : shown < promised) {
    return [violation(`the volume shows change ${shown}, but should show ${promised}`)]
  }
  const { injected } = disk
  const isExcused = () =>
    disk.injected !== injected || disk.loss !== undefined || driver.isFaulted !== isBroken
  try {
    const violations = await checkLiveVolume(driver, history)
    return isExcused() ? [] : violations
  } catch (error) {
    if (!isVfsErrnoError(error)) throw error
    if (isExcused() && !(error instanceof CorruptDiskError)) return []
    return [violation(`reading the volume failed: ${reasonOf(error)}`)]
  }
}

function violation(detail: string): Violation {
  return { property: DiskProperty.LIVE_READS, phase: CheckPhase.LIVE, detail }
}
