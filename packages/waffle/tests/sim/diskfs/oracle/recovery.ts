import { NodeKinds } from "../../../../core/node-kinds.js"
import type { FaultingMemoryDisk } from "../../../../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../../../../vfs/diskfs/engine.js"
import { Errno, isVfsErrnoError } from "../../../../vfs/errno.js"
import { BLOCK_SIZE, MutationKind } from "../../../../vfs/types.js"
import { IMMEDIATE_STEPS } from "./disk-steps.js"
import type { DiskHistory } from "./history.js"
import { inspectImage, type ImageReport } from "./image.js"
import { reasonOf } from "./image-walk.js"
import { compareTrees, type LogicalTree } from "./logical-tree.js"
import type { VolumeModel } from "./model.js"
import { CheckPhase, DiskProperty, type Violation } from "./properties.js"
import { agrees } from "./plain-data.js"
import { compareReceipts, describeReceipt } from "./receipts.js"
import { RecordedVolume } from "./recorded-volume.js"
import { StepDisk } from "./step-disk.js"
import { readVolume } from "./volume-reader.js"

const PROBE_BLOCKS = 3
/**
 * Growth that must be possible before a refusal counts: the probe's bytes, plus what one creation
 * and one write may copy of the volume's trees.
 */
const PROBE_ROOM = BigInt(PROBE_BLOCKS + 32)

/**
 * The volume keeps 1/64 of its blocks for deletes. Below this limit that is fewer than the pages
 * one delete copies, and a full volume refuses it, so the promise is only checked from here on.
 */
const SMALLEST_LIMIT_FOR_DELETES = 1024n

export type MountVolume = (disk: StepDisk, maxBlocks?: bigint) => Promise<DiskfsDriver>

const mountWritable: MountVolume = (disk, maxBlocks) =>
  DiskfsDriver.open(disk, { formatIfEmpty: false, autoGc: false, maxBlocks })

/** Mount a copy of `image`, use it and crash it again. */
export async function checkRecovery(
  image: FaultingMemoryDisk,
  state: VolumeModel,
  history: DiskHistory,
  options: { readonly maxBlocks?: bigint; readonly mount?: MountVolume },
): Promise<readonly Violation[]> {
  const { maxBlocks, mount = mountWritable } = options
  const disk = await StepDisk.fromImage(image, IMMEDIATE_STEPS, history.diskEvents)
  let driver: DiskfsDriver
  try {
    driver = await mount(disk, maxBlocks)
  } catch (error) {
    return [violation(DiskProperty.MOUNT, CheckPhase.RECOVERED, reasonOf(error))]
  }
  try {
    return await new RecoveredVolume(disk, driver, state, history, maxBlocks).check()
  } finally {
    // The copy is thrown away. Nothing it could still save matters.
    driver.relinquish()
    await driver.release()
  }
}

class RecoveredVolume {
  private readonly volume: RecordedVolume

  constructor(
    private readonly disk: StepDisk,
    private readonly driver: DiskfsDriver,
    private readonly state: VolumeModel,
    private readonly history: DiskHistory,
    private readonly maxBlocks: bigint | undefined,
  ) {
    this.volume = new RecordedVolume(driver, history, maxBlocks)
  }

  async check(): Promise<readonly Violation[]> {
    const phase = CheckPhase.RECOVERED
    const expected = this.state.tree()
    const before = await readVolume(this.driver, expected)
    const seen = compareTrees(expected, before, phase)
    const cleaned = await inspectImage(this.disk.cloneAfterCrash(), this.maxBlocks)
    const violations = seen.concat(
      this.compare(cleaned, this.state, phase),
      cleaned.leftovers.map((what) => violation(DiskProperty.LEFTOVERS, phase, `${what} remains`)),
      await this.reconcile(cleaned),
    )
    if (violations.length > 0) return violations
    const refused = await this.use(before)
    if (refused) return [refused]
    return this.crashAgain()
  }

  private compare(
    report: ImageReport,
    state: VolumeModel,
    phase: CheckPhase,
  ): readonly Violation[] {
    const damage = report.findings.map((finding): Violation => ({ ...finding, phase }))
    if (!report.tree) return damage
    return damage.concat(
      compareTrees(state.tree(), report.tree, phase),
      compareReceipts(state, report, phase),
    )
  }

  /**
   * A program that never got its answer asks the volume, which has to answer with the receipt on
   * the disk.
   */
  private async reconcile({ receipts }: ImageReport): Promise<readonly Violation[]> {
    const violations: Violation[] = []
    const report = (detail: string) =>
      violations.push(violation(DiskProperty.RECONCILE, CheckPhase.RECOVERED, detail))
    for (const [opId, want] of this.state.expectedReceipts()) {
      const have = await this.driver.reconcile(opId, want.fingerprint).catch(reasonOf)
      if (typeof have !== "object") {
        report(`${opId} is ${have ?? "unknown"}`)
        continue
      }
      const kept = receipts.get(opId)
      if (!agrees(kept, have) || !agrees(have, kept)) {
        report(`${opId} is answered as ${describeReceipt(have)}, unlike on the disk`)
      }
      if (!this.history.reaches(have.commitSequence, have.mutationSeq)) {
        report(`${opId} is answered as part of commit ${have.commitSequence}`)
      }
    }
    if (await this.driver.reconcile("oracle-never-asked", new Uint8Array())) {
      report("an operation nobody asked for has a receipt")
    }
    return violations
  }

  /** New work under the old limit. A volume without the room for it must still take a delete. */
  private async use(before: LogicalTree): Promise<Violation | undefined> {
    const phase = CheckPhase.RECOVERED
    let availableBlocks = 0n
    try {
      await this.driver.collectGarbage()
      availableBlocks = (await this.driver.statfs()).availableBlocks
      await this.writeProbe(before)
      await this.volume.sync()
      return undefined
    } catch (error) {
      const isLimited = this.maxBlocks !== undefined
      const isFull = isLimited && isVfsErrnoError(error) && error.errno === Errno.ENOSPC
      if (!isFull || availableBlocks >= PROBE_ROOM) {
        const detail = `with ${availableBlocks} blocks available: ${reasonOf(error)}`
        return violation(DiskProperty.ALLOCATION, phase, detail)
      }
    }
    if (this.maxBlocks !== undefined && this.maxBlocks < SMALLEST_LIMIT_FOR_DELETES) {
      return undefined
    }
    try {
      // A volume with its automatic collection would do this before it refuses a delete.
      await this.driver.collectGarbage()
      await this.deleteOne(before)
      await this.volume.sync()
      return undefined
    } catch (error) {
      const detail = `a full volume refused a delete: ${reasonOf(error)}`
      return violation(DiskProperty.ALLOCATION, phase, detail)
    }
  }

  private async writeProbe(before: LogicalTree): Promise<void> {
    const name = new TextEncoder().encode(freeName(before))
    const { inode } = await this.volume.apply({
      kind: MutationKind.CREATE,
      parent: this.driver.rootInode,
      name,
      nodeKind: NodeKinds.FILE,
      mode: 0o600,
      uid: 0,
      gid: 0,
      exclusive: true,
    })
    const bytes = new Uint8Array(PROBE_BLOCKS * BLOCK_SIZE).fill(0x5a)
    await this.volume.apply({
      kind: MutationKind.WRITE,
      inode: inode!.ino,
      offset: 0n,
      bytes,
      append: false,
    })
  }

  private async deleteOne(before: LogicalTree): Promise<void> {
    for (const [path, { kind }] of before) {
      const split = path.lastIndexOf("/")
      const parent = before.get(path.slice(0, Math.max(split, 0)))
      if (split < 0 || kind === NodeKinds.DIRECTORY || !parent || parent.sealed) continue
      const name = Uint8Array.from(path.slice(split + 1), (char) => char.charCodeAt(0))
      await this.volume.apply({ kind: MutationKind.UNLINK, parent: parent.ino!, name })
      return
    }
  }

  private async crashAgain(): Promise<readonly Violation[]> {
    const phase = CheckPhase.SECOND_CRASH
    const { throughMutation } = this.history.durabilityClaim()
    const report = await inspectImage(this.disk.cloneAfterCrash(), this.maxBlocks)
    const [state] = this.history.expectedAt(throughMutation).candidates
    if (!state || report.root?.mutationSeq !== throughMutation) {
      const detail = `the disk kept change ${report.root?.mutationSeq}, not ${throughMutation}`
      return [violation(DiskProperty.SYNC_LOST, phase, detail)]
    }
    return this.history.violations.concat(this.compare(report, state, phase))
  }
}

function freeName(before: LogicalTree): string {
  let name = "oracle-probe"
  while (before.has(`/${name}`)) name += "-"
  return name
}

function violation(property: DiskProperty, phase: CheckPhase, detail: string): Violation {
  return { property, phase, detail }
}
