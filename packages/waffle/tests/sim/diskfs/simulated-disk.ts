import type { FaultingMemoryDisk } from "../../../vfs/diskfs/disk.js"
import { decodeSuperblockSlot } from "../../../vfs/diskfs/format.js"
import { BLOCK_SIZE } from "../../../vfs/types.js"
import { CheckedSteps, type CrashReport } from "./checked-steps.js"
import { CheckDepth, checkCrashImage } from "./oracle/checker.js"
import type { DiskSteps } from "./oracle/disk-steps.js"
import { DiskHistory } from "./oracle/history.js"
import { VolumeModel } from "./oracle/model.js"
import { SiteRoom } from "./oracle/site-room.js"
import { StepDisk, type SurvivingWrites } from "./oracle/step-disk.js"

/** What a crash leaves for the next mount: the bytes, and what had been promised about them. */
export interface CrashedDisk {
  readonly image: FaultingMemoryDisk
  readonly history: DiskHistory
  readonly site: SiteRoom | undefined
}

export interface DiskSetup {
  readonly steps: DiskSteps
  readonly crashes: CrashReport
  /** The volume's limit in blocks. Undefined for the shipped one. */
  readonly maxBlocks: bigint | undefined
  /** The quota of the site in blocks. Undefined for a site that always has room. */
  readonly siteBlocks: number | undefined
  /** The blocks that the rest of a new site leaves. Undefined when it stores nothing. */
  readonly siteLeaves?: number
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
  /** What the volume shares its quota with. */
  readonly site: SiteRoom | undefined
  readonly checked: CheckedSteps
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

/** Errors have to come from this incarnation, so it never uses the room of an earlier one. */
function siteOf({ left, siteBlocks, siteLeaves }: DiskSetup): SiteRoom | undefined {
  if (left?.site) return SiteRoom.copyOf(left.site)
  if (siteBlocks === undefined) return undefined
  const site = new SiteRoom(siteBlocks)
  if (siteLeaves !== undefined) site.leave(siteLeaves)
  return site
}

/** The disk of this incarnation, checked on both sides of every request that writes. */
export async function attachDisk(setup: DiskSetup, owner?: RootOwner): Promise<AttachedDisk> {
  const { steps, crashes, maxBlocks, left } = setup
  const history = await historyAfter(setup, owner)
  const checked = new CheckedSteps(steps, crashes, maxBlocks)
  const site = siteOf(setup)
  const options = { ...history.diskEvents, site }
  const disk = left
    ? await StepDisk.fromImage(left.image, checked, options)
    : new StepDisk(checked, options)
  checked.watch(disk, history)
  attached = { disk, history, site, checked }
  return attached
}

/** Check what a crash would leave now, when no request to the disk is left to do it. */
export async function checkDisk(): Promise<void> {
  if (!attached) throw new Error("No disk was attached")
  await attached.checked.sample("the end")
}

/**
 * Whether the disk holds nothing but a first root that was cut off. Every mount refuses it, as any
 * root it cannot read, and nothing was saved yet. The volume has to be made again on a new disk.
 */
async function isTornFormat({ image, history }: CrashedDisk): Promise<boolean> {
  if (history.durabilityClaim().formatted) return false
  let isTorn = false
  for (const index of [0, 1] as const) {
    const slot = new Uint8Array(BLOCK_SIZE)
    await image.readMeta(index, slot)
    if (decodeSuperblockSlot(slot)) return false
    isTorn ||= slot.some((byte) => byte !== 0)
  }
  return isTorn
}

/**
 * The bytes a crash at this moment leaves, or undefined when the next mount needs a new disk.
 * Nothing of this incarnation may run afterwards.
 */
export async function crashDisk(survives: SurvivingWrites): Promise<CrashedDisk | undefined> {
  if (!attached) return undefined
  const { disk, history, site } = attached
  const crashed = { image: await disk.crashImage(survives), history, site }
  return (await isTornFormat(crashed)) ? undefined : crashed
}
