import { randomFrom } from "../../../fixtures/site-disk.js"
import { CheckDepth, checkCrashImage, checkLiveVolume, type CrashCheck } from "./checker.js"
import { CrashSampler } from "./crash-sampler.js"
import {
  type DiskFaultKind,
  FAULTS_OF_STEP,
  isRead,
  type DiskStep,
  type DiskSteps,
} from "./disk-steps.js"
import { TestVolume } from "./harness.js"
import { DiskHistory } from "./history.js"
import { DISK_PROMISES, type Violation } from "./properties.js"
import { RandomOperations, SHORT_OPERATIONS } from "./random-operations.js"
import { StepDisk } from "./step-disk.js"

/** The first mount formats the volume, the second one recovers it from a crash. */
const LIVES = [0, 1] as const
/** Keeps the second life of one seed apart from the first life of another. */
const LIFE_SEEDS = 1_000_000

interface CrashFinding extends Violation {
  readonly seed: number
  /** Which disk step of the run the crash was at. */
  readonly step: number
  readonly at: string
  /** What should have held. */
  readonly promise: string
}

export interface CrashRun {
  readonly seed: number
  readonly findings: readonly CrashFinding[]
  readonly steps: number
  readonly images: number
  readonly mounts: number
}

export interface CrashRunOptions {
  readonly seed: number
  readonly operations: number
  readonly maxBlocks?: bigint
  /** One in this many disk requests fails. Undefined for a disk that never does. */
  readonly faultEvery?: number
}

/** Takes the image a crash would leave before and after every request that writes. */
class CrashEverywhere implements DiskSteps {
  readonly findings: CrashFinding[] = []
  /** Set while the check itself reads the volume. */
  withoutFaults = false
  injected = 0
  steps = 0
  images = 0
  mounts = 0
  private sampler: CrashSampler | undefined
  private readonly chooseFault: (below: number) => number
  private readonly chooseSurvivor: (below: number) => number

  constructor(private readonly options: CrashRunOptions) {
    this.chooseFault = randomFrom(options.seed ^ 0x5bd1)
    this.chooseSurvivor = randomFrom(options.seed ^ 0x9e37)
  }

  watch(disk: StepDisk, history: DiskHistory): void {
    const { maxBlocks } = this.options
    this.sampler = new CrashSampler(disk, history, {
      maxBlocks,
      survives: () => this.chooseSurvivor(4) > 0,
      checked: (at, depth, { violations }) => {
        this.images++
        if (depth === CheckDepth.RECOVER) this.mounts++
        this.report(at, violations)
      },
    })
  }

  async before(step: DiskStep): Promise<DiskFaultKind | undefined> {
    this.steps++
    if (!isRead(step)) await this.crash(`before ${step.kind}`)
    const { faultEvery } = this.options
    if (this.withoutFaults || faultEvery === undefined || this.chooseFault(faultEvery) > 0)
      return undefined
    const kinds = FAULTS_OF_STEP[step.kind]
    this.injected++
    return kinds[this.chooseFault(kinds.length)]
  }

  async reply(step: DiskStep): Promise<void> {
    if (!isRead(step)) await this.crash(`after ${step.kind}`)
  }

  async crash(at: string): Promise<void> {
    await this.sampler?.sample(at)
  }

  report(at: string, violations: CrashCheck["violations"]): void {
    const { seed } = this.options
    for (const violation of violations) {
      const promise = DISK_PROMISES[violation.property].holds
      this.findings.push({ ...violation, seed, step: this.steps, at, promise })
    }
  }
}

/**
 * Run one fixed random sequence and crash it at every disk step. Then mount what the last crash
 * left and do the same again, which also crashes at every step of the recovery. After the first
 * broken promise the run stops, since what follows would only repeat it.
 */
export async function crashEverywhere(options: CrashRunOptions): Promise<CrashRun> {
  const steps = new CrashEverywhere(options)
  const { seed, maxBlocks } = options
  let history = new DiskHistory()
  let disk = new StepDisk(steps, history.diskEvents)
  for (const life of LIVES) {
    steps.watch(disk, history)
    await runLife(steps, { disk, history }, options, life)
    if (steps.findings.length > 0) break
    const image = await disk.crashImage()
    const inspect = { maxBlocks, depth: CheckDepth.INSPECT }
    const { violations, next } = await checkCrashImage(history, image, inspect)
    steps.report("the crash", violations)
    if (!next) break
    history = next
    disk = await StepDisk.fromImage(image, steps, history.diskEvents)
  }
  const { findings, images, mounts } = steps
  return { findings, images, mounts, steps: steps.steps, seed }
}

interface WatchedDisk {
  readonly disk: StepDisk
  readonly history: DiskHistory
}

async function runLife(
  steps: CrashEverywhere,
  { disk, history }: WatchedDisk,
  { seed, operations, maxBlocks }: CrashRunOptions,
  life: number,
): Promise<void> {
  const volume = await openUnlessFaulty(steps, { disk, history }, maxBlocks)
  if (!volume) return
  const existing = history.expectedAt(volume.driver.currentMutationSeq()).candidates[0]?.tree()
  const work = new RandomOperations(
    volume,
    randomFrom(seed + life * LIFE_SEEDS),
    existing,
    SHORT_OPERATIONS,
  )
  for (let count = 0; count < operations && steps.findings.length === 0; count++) {
    await work.step()
    if (volume.driver.isFaulted) break
  }
  if (steps.findings.length > 0) return
  steps.withoutFaults = true
  steps.report("the end", await checkLiveVolume(volume.driver, volume.history))
  await steps.crash("the end")
  steps.withoutFaults = false
}

/** An injected fault may refuse the mount. The images it left on the way are still checked. */
async function openUnlessFaulty(
  steps: CrashEverywhere,
  { disk, history }: WatchedDisk,
  maxBlocks: bigint | undefined,
): Promise<TestVolume | undefined> {
  const injected = steps.injected
  try {
    return await TestVolume.open(disk, history, maxBlocks)
  } catch (error) {
    if (steps.injected === injected) throw error
    return undefined
  }
}
