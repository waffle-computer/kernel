import { CheckDepth, checkCrashImage, type CrashCheck } from "./oracle/checker.js"
import {
  DiskStepKind,
  type DiskFaultKind,
  type DiskStep,
  type DiskSteps,
} from "./oracle/disk-steps.js"
import type { DiskHistory } from "./oracle/history.js"
import type { StepDisk, SurvivingWrites } from "./oracle/step-disk.js"

const READS: ReadonlySet<DiskStep["kind"]> = new Set([DiskStepKind.READ, DiskStepKind.READ_META])

/** The more writes no flush covered, the less one more of them changes: of n, look at 8 / n. */
const FULLY_CHECKED_WRITES = 8

/** Rare states of the disk that a campaign has to see. */
export const DiskWitness = {
  /** A program changed the volume before it heard that the root before the change had landed. */
  CHANGED_DURING_COMMIT: "disk.changed-during-commit",
  /** Every block was flushed, but a crash still finds the old root. */
  FLUSHED_UNDER_OLD_ROOT: "disk.flushed-under-old-root",
  /** Everything in an extent was deleted, and the disk took the whole extent back. */
  EXTENT_RECLAIMED: "disk.extent-reclaimed",
} as const
export type DiskWitness = (typeof DiskWitness)[keyof typeof DiskWitness]

/** Who hears about the crash images. */
export interface CrashReport {
  /** Which of the writes no flush covered are on the disk after a crash. */
  readonly survives: SurvivingWrites
  /** Whether to look at this one of many images that hardly differ. */
  sampled(oneIn: number): boolean
  checked(at: string, depth: CheckDepth, check: CrashCheck): void
  reached(state: DiskWitness): void
}

/** Checks what a crash would leave on both sides of every request that writes. */
export class CheckedSteps implements DiskSteps {
  private disk: StepDisk | undefined
  private history: DiskHistory | undefined
  private lastRecovered = ""
  private lastInspected = ""

  constructor(
    private readonly steps: DiskSteps,
    private readonly report: CrashReport,
    private readonly maxBlocks: bigint | undefined,
  ) {}

  /** Until this is called there is nothing to check. */
  watch(disk: StepDisk, history: DiskHistory): void {
    this.disk = disk
    this.history = history
  }

  async before(step: DiskStep): Promise<DiskFaultKind | undefined> {
    const fault = await this.steps.before(step)
    if (!READS.has(step.kind)) await this.crash(`before ${step.kind}`)
    if (step.kind === DiskStepKind.RECLAIM && fault === undefined) {
      this.report.reached(DiskWitness.EXTENT_RECLAIMED)
    }
    return fault
  }

  async reply(step: DiskStep): Promise<void> {
    if (!READS.has(step.kind)) await this.crash(`after ${step.kind}`)
    if (step.kind !== DiskStepKind.PUBLISH) return this.steps.reply(step)
    await this.witnessOldRoot(step.commitSequence)
    await this.steps.reply(step)
    this.witnessChange(step.commitSequence)
  }

  /** One image without the unflushed writes, and one that kept some of them. */
  private async crash(at: string): Promise<void> {
    const { disk, history } = this
    if (!disk || !history) return
    const { commit, throughMutation, formatted } = history.durabilityClaim()
    // An image that cannot differ from the last one, under the same promises, needs no mount.
    const state = `${disk.durableVersion}/${formatted}/${commit}/${throughMutation}`
    if (state !== this.lastRecovered) {
      this.lastRecovered = state
      await this.check(at, () => false, CheckDepth.RECOVER)
    }
    if (disk.unflushedCount === 0 || `${state}/${disk.version}` === this.lastInspected) return
    this.lastInspected = `${state}/${disk.version}`
    if (!this.report.sampled(Math.ceil(disk.unflushedCount / FULLY_CHECKED_WRITES))) return
    await this.check(at, this.report.survives, CheckDepth.INSPECT)
  }

  private async check(at: string, survives: SurvivingWrites, depth: CheckDepth): Promise<void> {
    const image = await this.disk!.crashImage(survives)
    const { maxBlocks } = this
    const check = await checkCrashImage(this.history!, image, { maxBlocks, depth })
    this.report.checked(at, depth, check)
  }

  private witnessChange(commitSequence: bigint): void {
    const root = this.history?.publishedRoot(commitSequence)
    if (root && this.history!.highestAnswered > root.mutationSeq) {
      this.report.reached(DiskWitness.CHANGED_DURING_COMMIT)
    }
  }

  private async witnessOldRoot(commitSequence: bigint): Promise<void> {
    const { disk, history } = this
    if (!disk || !history || disk.unflushedCount > 0) return
    const inspect = { maxBlocks: this.maxBlocks, depth: CheckDepth.INSPECT }
    const { next } = await checkCrashImage(history, await disk.crashImage(), inspect)
    if (next && next.durabilityClaim().commit < commitSequence) {
      this.report.reached(DiskWitness.FLUSHED_UNDER_OLD_ROOT)
    }
  }
}
