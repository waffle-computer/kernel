import type { World } from "../../simulator.ts"
import type { HeardCall, SweepSetup, WrongCall } from "./answer-sweep.ts"

/** Which interface of a run the wrong answer comes through. */
export const SweptSide = {
  DRIVER: "driver",
  PAGE: "page",
  /** The driver that mounts a copy of a crashed disk, to see whether the volume recovers. */
  RECOVERY: "recovery",
} as const
export type SweptSide = (typeof SweptSide)[keyof typeof SweptSide]

/** One wrong answer in a whole run, as JSON data. */
export interface PlannedWrong extends WrongCall {
  /** The mount, counted from 0. */
  readonly life: number
  readonly side: SweptSide
}

/** Only a sweep adds this to the input of a run. Without a plan the run lists what could be wrong. */
export interface SweepInput {
  readonly plan?: PlannedWrong
}

/** A call of a run without a plan. */
export interface ListedCall extends HeardCall, Pick<PlannedWrong, "life" | "side"> {}

/** What a run of a sweep writes into its trace. */
export type SweepNote =
  /** A `ListedCall` as text, since a trace writes an object that is there twice only once. */
  | { readonly heard: string }
  | { readonly given: true }
  | { readonly answered: boolean }
  | { readonly ranOut: true }

/** The one wrong answer of a run, or the list of all that it could be given. */
export class RunSweep {
  private isAnswered = false

  constructor(
    private readonly world: World,
    private readonly input: SweepInput | undefined,
  ) {}

  /** Up to its wrong answer a run repeats the one without, whose checks all passed. */
  readonly isRepeating = (): boolean => this.input?.plan !== undefined && !this.isAnswered

  /** What one side of one mount has to do for it. */
  setup(life: number, side: SweptSide): SweepSetup | undefined {
    if (!this.input) return undefined
    const { plan } = this.input
    if (plan && (plan.life !== life || plan.side !== side)) return undefined
    const note = (fact: SweepNote) => this.world.note(fact)
    return {
      plan,
      heard: (call) =>
        note({ heard: JSON.stringify({ ...call, life, side } satisfies ListedCall) }),
      given: () => {
        this.isAnswered = true
        note({ given: true })
      },
      answered: (isWrong) => {
        this.isAnswered = true
        note({ answered: isWrong })
      },
      ranOut: () => note({ ranOut: true }),
    }
  }
}
