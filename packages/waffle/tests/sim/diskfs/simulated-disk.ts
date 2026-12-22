import type { FaultingMemoryDisk } from "../../../vfs/diskfs/disk.js"
import { CheckedSteps, type CrashReport } from "./checked-steps.js"
import { CheckDepth, checkCrashImage } from "./oracle/checker.js"
import type { DiskSteps } from "./oracle/disk-steps.js"
import { DiskHistory } from "./oracle/history.js"
import { VolumeModel } from "./oracle/model.js"
import { StepDisk, type SurvivingWrites } from "./oracle/step-disk.js"

/** What a crash leaves for the next mount: the bytes, and what had been promised about them. */
export interface CrashedDisk {
  readonly image: FaultingMemoryDisk
  readonly history: DiskHistory
}

export interface DiskSetup {
  readonly steps: DiskSteps
  readonly crashes: CrashReport
  /** The volume's limit in blocks. Undefined for the shipped one. */
  readonly maxBlocks: bigint | undefined
  /** Undefined for a new disk. */
  readonly left: CrashedDisk | undefined
}

/** Whom the driver gives the root directory when it formats the disk. */
export interface RootOwner {
  readonly uid: number
  readonly gid: number
}

export interface AttachedDisk {
  readonly disk: StepDisk
  readonly history: DiskHistory
}

let attached: AttachedDisk | undefined

/** The history of the mount to come. An image that never held a volume starts a new one. */
async function historyAfter(
  { left, maxBlocks, crashes }: DiskSetup,
  owner: RootOwner | undefined,
): Promise<DiskHistory> {
  const unformatted = new DiskHistory(new VolumeModel(owner))
  if (!left) return unformatted
  const inspect = { maxBlocks, depth: CheckDepth.INSPECT }
  const check = await checkCrashImage(left.history, left.image, inspect)
  crashes.checked("the crash", CheckDepth.INSPECT, check)
  return check.next ?? unformatted
}

/** The disk of this incarnation, checked on both sides of every request that writes. */
export async function attachDisk(setup: DiskSetup, owner?: RootOwner): Promise<AttachedDisk> {
  const { steps, crashes, maxBlocks, left } = setup
  const history = await historyAfter(setup, owner)
  const checked = new CheckedSteps(steps, crashes, maxBlocks)
  const options = { onPublish: history.publish }
  const disk = left
    ? await StepDisk.fromImage(left.image, checked, options)
    : new StepDisk(checked, options)
  checked.watch(disk, history)
  attached = { disk, history }
  return attached
}

/** The bytes a crash at this moment leaves. Nothing of this incarnation may run afterwards. */
export async function crashDisk(survives: SurvivingWrites): Promise<CrashedDisk | undefined> {
  if (!attached) return undefined
  const { disk, history } = attached
  return { image: await disk.crashImage(survives), history }
}
