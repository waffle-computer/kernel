import { ActorKilledError, fc, TICKS_PER_MS, type Actor, type World } from "../simulator.ts"
import type { CrashReport } from "./checked-steps.ts"
import { CheckDepth } from "./oracle/checker.ts"
import {
  DiskFaultKind,
  DiskStepKind,
  FAULTS_OF_STEP,
  type DiskStep,
  type DiskSteps,
} from "./oracle/disk-steps.ts"
import type { Violation } from "./oracle/properties.ts"
import type { SurvivingWrites } from "./oracle/step-disk.ts"
import { DiskWitness } from "./oracle/witnesses.ts"
import type { CrashedDisk, DiskSetup } from "./simulated-disk.ts"

/** Checks a campaign has to have made. Each covers many promises, and a failure names the one. */
export const DiskCheck = {
  CRASH_IMAGE: "disk.crash-image",
  RECOVERY: "disk.recovery",
  LIVE_VOLUME: "disk.live-volume",
} as const

/** Rare states that every suite with a disk reaches. */
export const DISK_WITNESSES: readonly string[] = [
  DiskWitness.CHANGED_DURING_COMMIT,
  DiskWitness.FLUSHED_UNDER_OLD_ROOT,
]

/** How long a message, a request to the disk or its reply may take. */
export const DELAYS = [0, 1, 30].map((ms) => ms * TICKS_PER_MS)

/** One in this many requests of a kind that a seed lets fail does. */
const FAULT_ODDS = 15
/** Rare enough that an operation of hundreds of requests often succeeds, or fails near its end. */
const RARE_FAULT_ODDS = 400
/** The same for a root after the first. There are far fewer of them than of blocks. */
const ROOT_FAULT_ODDS = 3

/** One in this many requests of a kind loses the disk for good, where a seed lets that happen. */
const LOSS_ODDS = 1_000

/** One in this many requests finds the storage full for a while, where a seed lets that happen. */
const FULL_ODDS = 200
/** How many requests the storage stays full for, unless someone makes room before. */
const FULL_REQUESTS = 60

/** One in this many commands is followed by a sync. */
const SYNC_ODDS = 4
/** Once nothing is under way, one in this many commands comes after a look at the volume. */
const LOOK_ODDS = 4
/** One in this many commands comes after a pause. */
const PAUSE_ODDS = 10
/** Long enough for what a volume puts off until nobody uses it. */
const PAUSE_MS = 2_000

const MAX_COMMANDS = 40
/** A long copy alone takes hundreds of requests. */
const SHORT_LIFE = 600
const LONG_LIFE = 4_000
const MAX_NUMBERS = 24
/** Enough places for every kind of command a suite has. */
const MOST_KINDS = 24
/** How many times as often as usual a kind of command is asked for. */
const TIMES = [1, 0, 1, 6]
/** The same for a life with only a few kinds, which then follow each other all the time. */
const FEW = [0, 0, 0, 0, 1]

export interface Command {
  /** Decide what is asked. Each command has its own, so leaving one out never changes another. */
  readonly numbers: readonly number[]
  /** Wait for everything under way before this one starts. */
  readonly waits: boolean
}

export interface Life {
  readonly commands: readonly Command[]
  /** The disk request at which this life ends, unless its commands end first. */
  readonly crashAt: number
  /** One in this many requests fails, of a kind that fails at all. */
  readonly faultOdds: number
  /** How many times as often as usual each kind of command is asked for. Empty is the usual mix. */
  readonly mix: readonly number[]
}

const command: fc.Arbitrary<Command> = fc.record({
  numbers: fc.array(fc.nat({ max: 999 }), { maxLength: MAX_NUMBERS, size: "max" }),
  waits: fc.boolean(),
})

const mixOf = (times: readonly number[]) =>
  fc.array(fc.constantFrom(...times), { minLength: MOST_KINDS, maxLength: MOST_KINDS })

const life: fc.Arbitrary<Life> = fc.record({
  commands: fc.array(command, { maxLength: MAX_COMMANDS, size: "max" }),
  crashAt: fc.oneof(fc.nat({ max: SHORT_LIFE }), fc.nat({ max: LONG_LIFE })),
  faultOdds: fc.constantFrom(FAULT_ODDS, RARE_FAULT_ODDS),
  mix: fc.oneof(fc.constant([]), mixOf(TIMES), mixOf(FEW)),
})

/** A few mounts of one disk, each ended by a crash. */
export const lives: fc.Arbitrary<readonly Life[]> = fc.array(life, { minLength: 1, maxLength: 3 })

export function reportViolations(world: World, violations: readonly Violation[]): void {
  for (const { property, phase, detail } of violations) {
    world.always(property, false, phase, detail)
  }
}

/** What the actor that holds a disk exports. */
interface DiskHolder {
  crashDisk(survives: SurvivingWrites): Promise<CrashedDisk | undefined>
}

interface DiskLifeOptions {
  readonly maxBlocks?: bigint
  readonly siteBlocks?: number
  readonly siteLeaves?: number
  /** Undefined for a disk that neither fails nor crashes. */
  readonly crashAt: number | undefined
  /** One in this many requests fails, of a kind that fails at all. */
  readonly faultOdds?: number
  /** Whoever else dies in the same crash, such as the page of a tab. */
  readonly others?: readonly Actor[]
}

/** What a full storage answers to a request that needs room. */
function refusal(step: DiskStep): DiskFaultKind | undefined {
  return FAULTS_OF_STEP[step.kind].includes(DiskFaultKind.QUOTA) ? DiskFaultKind.QUOTA : undefined
}

function chooseFault(world: World, step: DiskStep, faultOdds: number) {
  const { kind } = step
  const isLaterRoot = step.kind === DiskStepKind.PUBLISH && step.commitSequence > 1n
  const odds = isLaterRoot ? ROOT_FAULT_ODDS : faultOdds
  if (world.buggify(`disk lost by ${kind}`, LOSS_ODDS)) return DiskFaultKind.LOST
  if (!world.buggify(`disk ${kind}`, odds)) return undefined
  const kinds = FAULTS_OF_STEP[kind]
  return kinds[world.pick(`fault ${kind}`, kinds.length)]
}

/** The disk of one incarnation of its holder, from the first request to the crash. */
export class DiskLife<Program extends DiskHolder> {
  private readonly crashed = Promise.withResolvers<CrashedDisk | undefined>()
  private readonly survives: SurvivingWrites
  private requests = 0
  private isFaulty: boolean
  /** The request at which the storage has room again. */
  private fullUntil = 0

  constructor(
    private readonly world: World,
    private readonly holder: Actor<Program>,
    private readonly options: DiskLifeOptions,
  ) {
    this.survives = () => world.pick("survivor", 2) === 1
    this.isFaulty = options.crashAt !== undefined
  }

  /** From now on nothing goes wrong, until the crash. */
  heal(): void {
    this.isFaulty = false
    this.fullUntil = 0
  }

  /** Something else takes all the room there is, until `heal` or for many requests. */
  fill(): void {
    this.fullUntil = this.requests + FULL_REQUESTS
  }

  setup(left: CrashedDisk | undefined): DiskSetup {
    const { maxBlocks, siteBlocks, siteLeaves } = this.options
    const site = { siteBlocks, siteLeaves }
    return { steps: this.steps(), crashes: this.crashReport(), maxBlocks, ...site, left }
  }

  /** Run `work`, then crash. A crash in the middle of it ends the work without an answer. */
  async liveUntilCrash(work: Promise<void>): Promise<CrashedDisk | undefined> {
    await work.catch((error: unknown) => {
      if (!(error instanceof ActorKilledError)) throw error
    })
    this.scheduleCrash()
    return this.crashed.promise
  }

  /** The disk answers in order, but every request and every reply takes its own time. */
  private steps(): DiskSteps {
    const { options } = this
    return {
      before: (step) => {
        this.requests += 1
        if (this.requests === options.crashAt) this.scheduleCrash()
        return this.later("disk", step, this.isFaulty ? this.fault(step) : undefined)
      },
      reply: (step) => this.later("disk reply", step, undefined),
    }
  }

  private fault(step: DiskStep): DiskFaultKind | undefined {
    if (this.world.buggify("disk full", FULL_ODDS)) this.fill()
    const chosen = chooseFault(this.world, step, this.options.faultOdds ?? FAULT_ODDS)
    return chosen ?? (this.requests <= this.fullUntil ? refusal(step) : undefined)
  }

  private later<T>(kind: string, detail: DiskStep, value: T): Promise<T> {
    const { world, holder } = this
    const queue = `${kind} of ${holder.name}`
    return new Promise((resolve) => {
      holder.post({ kind, queue, detail, delay: world.transit(), run: () => resolve(value) })
    })
  }

  private scheduleCrash(): void {
    this.world.schedule("crash", 0, () => {
      if (!this.holder.alive) return
      this.crashed.resolve(this.holder.program.crashDisk(this.survives))
      for (const actor of [this.holder as Actor].concat(this.options.others ?? [])) {
        this.world.kill(actor)
      }
    })
  }

  private crashReport(): CrashReport {
    const { world, holder, survives } = this
    return {
      survives,
      sampled: (oneIn) => world.pick("sample", oneIn) === 0,
      // The page may hear of a promise first, but only the holder can mount a copy of its disk.
      later: (check) =>
        new Promise((resolve) => {
          const queue = `checks of ${holder.name}`
          holder.post({ kind: "check", queue, run: () => resolve(check()) })
        }),
      checked: (at, depth, { violations, next }) => {
        const claim = next?.durabilityClaim()
        world.note({ crash: at, depth, commit: claim?.commit, change: claim?.throughMutation })
        reportViolations(world, violations)
        const check = depth === CheckDepth.RECOVER ? DiskCheck.RECOVERY : DiskCheck.CRASH_IMAGE
        world.always(check, true, "")
      },
      reached: (state) => world.sometimes(state),
    }
  }
}

interface Work {
  change(numbers: readonly number[]): Promise<unknown>
  /** Save everything changed so far. */
  sync(): Promise<unknown>
  /** Compare the volume with what it answered. Nothing else is under way. */
  look(): Promise<unknown>
}

/** Let virtual time pass without asking anything. */
export function rest(world: World, ms: number): Promise<void> {
  return new Promise((resolve) => world.schedule("rest", ms * TICKS_PER_MS, resolve))
}

/**
 * Start `commands` in order, letting them overlap unless one waits for those before it. Some are
 * followed by a sync, which overlaps with the commands after it.
 */
export async function runCommands(
  world: World,
  commands: readonly Command[],
  { change, sync, look }: Work,
): Promise<void> {
  const run = async (numbers: readonly number[]): Promise<void> => {
    await change(numbers)
    if (world.pick("sync after change", SYNC_ODDS) === 1) await sync()
  }
  let underWay: Promise<unknown>[] = []
  for (const { numbers, waits } of commands) {
    if (waits) {
      await Promise.all(underWay)
      underWay = []
      if (world.pick("look", LOOK_ODDS) === 1) await look()
    }
    if (world.pick("pause", PAUSE_ODDS) === 1) await rest(world, PAUSE_MS)
    const running = run(numbers)
    // A crash during a pause ends it before anyone waits for it. Who waits later still hears.
    running.catch(() => undefined)
    underWay.push(running)
  }
  await Promise.all(underWay)
  await look()
}
