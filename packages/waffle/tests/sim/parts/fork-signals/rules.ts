/** Which signals a child has that is made while they come. As on Linux: none of the group's is lost, and none comes twice. */
import { P, ProcState, Signal } from "../../../../kernel/tables/layout.ts"
import { NOBODY } from "../../lock/owners.ts"
import type { Note, Rules } from "../../threads.ts"
import { PartRules } from "../rules.ts"
import { processWord, wordsOf } from "../tables.ts"
import { type ForkPlan, N, Role, Saw, Treats } from "./plan.ts"

export const ForkProperty = {
  /** The child has the signal of its group, or its parent had it before. One that ends the parent leaves no child. */
  CHILD: "fork-signals.child",
  /** The parent gets it once. */
  PARENT: "fork-signals.parent",
  /** Once the parent has been told to go on, neither it nor its child is stopped. */
  GOES_ON: "fork-signals.goes-on",
} as const
/** When the signal came. */
export const ForkMoment = {
  BEFORE: "fork-signals.before-the-part-that-nothing-cuts-short",
  DURING: "fork-signals.before-the-child-is-there",
  AFTER: "fork-signals.once-the-child-is-there",
} as const
type Moment = (typeof ForkMoment)[keyof typeof ForkMoment]

const TERM = 15
export const signalOf = ({ treats }: ForkPlan): number =>
  treats === Treats.STOPS ? Signal.STOP : TERM
export const isContinued = ({ treats, goesOn }: ForkPlan): boolean =>
  goesOn && treats === Treats.STOPS
export interface Rows {
  readonly memory: SharedArrayBuffer
  readonly parent: number
}
class Story {
  private moment: Moment = ForkMoment.BEFORE
  /** When the signal came. */
  came: Moment | undefined
  child = 0
  /** The parent had run its handler before that part began. */
  wasEarly = false
  readonly answers: number[] = []
  readonly handled: number[] = []
  constructor(private readonly parent: number) {}
  add({ actor, kind, a, b }: Note): void {
    switch (kind) {
      case N.FORKED:
        this.child = a
        return
      case N.SENT:
        return void this.answers.push(a)
      case N.HANDLES:
        this.handled.push(a)
        if (this.moment === ForkMoment.BEFORE) this.wasEarly = true
        return
      case Saw.INSIDE:
        if (a === this.parent && b > 0) this.moment = ForkMoment.DURING
        return
      case Saw.BORN:
        this.moment = ForkMoment.AFTER
        return
      case Saw.COMES:
        if (actor === (Role.SENDER as number) && a === this.parent) this.came ??= this.moment
    }
  }
}

export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: ForkPlan,
  { memory, parent }: Rows,
): void {
  const parts = new PartRules(rules, NOBODY)
  const story = new Story(parent)
  for (const note of notes) {
    parts.add(note)
    story.add(note)
  }
  const { came, child, handled, answers } = story
  if (came) rules.sometimes(came)
  const tables = wordsOf(memory)
  const signal = signalOf(plan)
  const goesOn = isContinued(plan)
  /** How often the signal has reached this process. */
  const timesIn = (slot: number): number => {
    const word = (field: P): number => processWord(tables, slot, field)
    if (word(P.State) === ProcState.Free) return 0
    const waits = (word(P.Shared) & (1 << signal)) !== 0
    const seen = [word(P.Kill) === signal, word(P.Stopped) === signal, waits]
    return seen.filter(Boolean).length + handled.filter((row) => row === slot).length
  }
  const about = `${Treats[plan.treats]}${plan.isAlone ? " alone" : ""}${plan.isApart ? " apart" : ""}: came ${came ?? "never"}, fork answered ${child}, kill ${answers.join()}`
  const isSent = answers.length === 1 + Number(goesOn) && answers.every((answer) => answer === 0)
  rules.always(ForkProperty.PARENT, isSent && came !== undefined, "it was not sent", about)
  const mayFork = plan.treats !== Treats.ENDS || came === ForkMoment.AFTER
  rules.always(ForkProperty.CHILD, child > 0 === mayFork, "a child too many or none", about)
  if (goesOn) {
    const isStopped = [parent, child].some((slot) => slot > 0 && timesIn(slot) > 0)
    rules.always(ForkProperty.GOES_ON, !isStopped, "one of them stays stopped", about)
    return parts.end(memory)
  }
  rules.always(ForkProperty.PARENT, timesIn(parent) === 1, "the parent did not get it once", about)
  if (child > 0) {
    const [got, wanted] = [timesIn(child), Number(isForChild(plan, story))]
    rules.always(
      ForkProperty.CHILD,
      got === wanted,
      `the child got it ${got} times and not ${wanted}`,
      about,
    )
  }
  parts.end(memory)
}
function isForChild({ isAlone, isApart, treats }: ForkPlan, { came, wasEarly }: Story): boolean {
  if (isAlone || isApart) return false
  if (treats === Treats.HOLDS_BACK) return came !== ForkMoment.BEFORE
  return !wasEarly
}
