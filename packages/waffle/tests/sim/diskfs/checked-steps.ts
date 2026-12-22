import { CheckDepth, checkCrashImage, type CrashCheck } from "./oracle/checker.js"
import { CrashSampler, type CrashSamplerOptions } from "./oracle/crash-sampler.js"
import {
  DiskStepKind,
  isRead,
  type DiskFaultKind,
  type DiskStep,
  type DiskSteps,
} from "./oracle/disk-steps.js"
import type { DiskHistory } from "./oracle/history.js"
import type { StepDisk } from "./oracle/step-disk.js"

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
export interface CrashReport extends Omit<CrashSamplerOptions, "maxBlocks"> {
  checked(at: string, depth: CheckDepth, check: CrashCheck): void
  reached(state: DiskWitness): void
}

interface Watched {
  readonly disk: StepDisk
  readonly history: DiskHistory
  readonly sampler: CrashSampler
}

/** Checks what a crash would leave on both sides of every request that writes. */
export class CheckedSteps implements DiskSteps {
  private watched: Watched | undefined

  constructor(
    private readonly steps: DiskSteps,
    private readonly report: CrashReport,
    private readonly maxBlocks: bigint | undefined,
  ) {}

  /** Until this is called there is nothing to check. */
  watch(disk: StepDisk, history: DiskHistory): void {
    const { report, maxBlocks } = this
    const sampler = new CrashSampler(disk, history, {
      maxBlocks,
      survives: report.survives,
      checked: (...found) => report.checked(...found),
      later: report.later,
      isRepeating: report.isRepeating,
    })
    this.watched = { disk, history, sampler }
  }

  async before(step: DiskStep): Promise<DiskFaultKind | undefined> {
    const fault = await this.steps.before(step)
    if (!isRead(step)) await this.sample(`before ${step.kind}`)
    if (step.kind === DiskStepKind.RECLAIM && fault === undefined) {
      this.report.reached(DiskWitness.EXTENT_RECLAIMED)
    }
    return fault
  }

  async reply(step: DiskStep): Promise<void> {
    if (!isRead(step)) await this.sample(`after ${step.kind}`)
    if (step.kind !== DiskStepKind.PUBLISH) return this.steps.reply(step)
    await this.witnessOldRoot(step.commitSequence)
    await this.steps.reply(step)
    this.witnessChange(step.commitSequence)
  }

  /** Check what a crash now would leave. */
  async sample(at: string): Promise<void> {
    await this.watched?.sampler.sample(at)
  }

  private witnessChange(commitSequence: bigint): void {
    if (!this.watched) return
    const { history } = this.watched
    const root = history.publishedRoot(commitSequence)
    if (root && history.highestAnswered > root.mutationSeq) {
      this.report.reached(DiskWitness.CHANGED_DURING_COMMIT)
    }
  }

  /** The same image was just checked, so what it holds is all that matters here. */
  private async witnessOldRoot(commitSequence: bigint): Promise<void> {
    if (!this.watched || this.watched.disk.unflushedCount > 0) return
    if (this.report.isRepeating?.()) return
    const history = this.watched.history.snapshot()
    const inspect = { maxBlocks: this.maxBlocks, depth: CheckDepth.INSPECT }
    const { next } = await checkCrashImage(history, await this.watched.disk.crashImage(), inspect)
    if (next && next.durabilityClaim().commit < commitSequence) {
      this.report.reached(DiskWitness.FLUSHED_UNDER_OLD_ROOT)
    }
  }
}
