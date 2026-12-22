import { CheckDepth, checkCrashImage, type CrashCheck } from "./checker.js"
import type { DiskHistory } from "./history.js"
import type { StepDisk, SurvivingWrites } from "./step-disk.js"

const NONE_SURVIVE: SurvivingWrites = () => false

export interface CrashSamplerOptions {
  /** The limit the volume was mounted with. */
  readonly maxBlocks?: bigint
  /** Which of the writes no flush covered are on the disk after a crash. */
  readonly survives: SurvivingWrites
  checked(at: string, depth: CheckDepth, check: CrashCheck): void
  /** Runs the check of a promise, which anybody may have been given. Undefined to run it there. */
  readonly later?: (check: () => Promise<void>) => Promise<void>
  /** Whether the same images were checked before, so that there is nothing to find in them. */
  readonly isRepeating?: () => boolean
}

const AT_ONCE = (check: () => Promise<void>): Promise<void> => check()

/**
 * Checks what a crash would leave of one running volume. It takes the image and the promises at the
 * moment it is asked, so the volume may go on while the check runs.
 */
export class CrashSampler {
  /** What decides the image without unflushed writes, and what is asked of it. */
  private lastState = ""
  private underWay: Promise<void> = Promise.resolve()

  constructor(
    private readonly disk: StepDisk,
    private readonly history: DiskHistory,
    private readonly options: CrashSamplerOptions,
  ) {
    // The next request to the disk may already hide that a promise was given too early.
    history.onPromise = () => void this.sampleDurable("at a promise", options.later)
  }

  /** Check the image without the unflushed writes, and one that kept some of them. */
  sample(at: string): Promise<void> {
    void this.sampleDurable(at)
    if (this.disk.unflushedCount === 0) return this.underWay
    return this.take(at, this.options.survives, CheckDepth.INSPECT)
  }

  /** An image that cannot differ from the last one, under the same promises, needs no new mount. */
  private sampleDurable(at: string, run = AT_ONCE): Promise<void> {
    const { commit, throughMutation, formatted } = this.history.durabilityClaim()
    const known = this.history.violations.length
    const promised = `${formatted}/${commit}/${throughMutation}/${known}`
    const state = `${this.disk.durableVersion}/${promised}`
    if (state === this.lastState) return this.underWay
    this.lastState = state
    return this.take(at, NONE_SURVIVE, CheckDepth.RECOVER, run)
  }

  private take(
    at: string,
    survives: SurvivingWrites,
    depth: CheckDepth,
    run = AT_ONCE,
  ): Promise<void> {
    if (this.options.isRepeating?.()) return this.underWay
    const history = this.history.snapshot()
    const image = this.disk.crashImage(survives)
    const { maxBlocks } = this.options
    const check = async () => {
      const found = await checkCrashImage(history, await image, { maxBlocks, depth })
      this.options.checked(at, depth, found)
    }
    this.underWay = this.underWay.then(() => run(check))
    return this.underWay
  }
}
