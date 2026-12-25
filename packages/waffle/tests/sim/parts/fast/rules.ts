/** What must hold for calls that take the lock by themselves, while one of those who make them is ended. */
import { IS_RETIRED } from "../../../kernel/core.ts"
import { Seen } from "../../lock/watch.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { PartRules } from "../rules.ts"
import { COPY, type FastPlan, N, pageOf, PIPE, VICTIM } from "./plan.ts"

export const FastProperty = {
  /** Every call does what it says, unless the page has ended the one that makes it. */
  ANSWERS: "fast.answers",
  /** Only Workers that were told to stop hear that they have to. */
  STOPPED: "fast.stopped",
  /** Everybody has what they had at the beginning, and the one that was ended has nothing. */
  LEFT: "fast.left",
} as const
/** A Worker heard in the middle of its calls that it has to stop. */
export const HEARD = "fast.heard"
/** The page undid a call that was half done. Only a list of orders has to come to it. */
export const UNDONE = "fast.undone"

export interface Process {
  readonly isRunning: boolean
  readonly open: readonly number[]
}
interface Left {
  readonly plan: FastPlan
  readonly memory: SharedArrayBuffer
  readonly processes: readonly Process[]
}
/** Both ends of the pipe. */
const AT_FIRST = [PIPE, PIPE + 1]

class Story {
  readonly parts: PartRules
  /** Who was told to stop. From then on its process is over, and nobody needs an answer. */
  private readonly told = new Set<number>()
  isGivenUp = false
  constructor(
    private readonly rules: Rules,
    page: number,
  ) {
    this.parts = new PartRules(rules, page)
  }
  add(note: Note): void {
    const { actor, kind, a, b, step } = note
    if (kind === N.STOPPED) this.parts.lock.leaves(note)
    else this.parts.add(note)
    if (kind === Seen.MARK && b === IS_RETIRED) this.told.add(a - 1)
    if (kind === N.GIVEN_UP) this.isGivenUp = true
    if (kind === N.BURIED) this.parts.buried(VICTIM)
    if (kind === N.BURIED && a > 0) this.rules.sometimes(UNDONE)
    if (kind === N.COPIED || kind === N.CLOSED) {
      const isRight = a === (kind === N.COPIED ? COPY : 0)
      this.rules.always(
        FastProperty.ANSWERS,
        isRight || this.told.has(actor),
        `a call was refused for no reason`,
        `Worker ${actor} was told ${a} at step ${step}`,
      )
    }
    if (kind !== N.STOPPED) return
    this.rules.sometimes(HEARD)
    this.rules.always(
      FastProperty.STOPPED,
      this.told.has(actor),
      "a Worker was turned away that nobody had ended",
      `actor ${actor} at step ${step}`,
    )
  }
}

export function check(rules: Rules, notes: readonly Note[], left: Left): void {
  const { plan, memory, processes } = left
  const story = new Story(rules, pageOf(plan))
  for (const note of notes) story.add(note)
  // Nobody uses the tables of a system that was given up.
  if (story.isGivenUp) return story.parts.lock.end(true)
  const isGone = notes.some(({ actor, kind }) => actor === VICTIM && kind === Happened.DIED)
  for (const [worker, { isRunning, open }] of processes.entries()) {
    const isEnded = worker === VICTIM && isGone
    const had = isEnded ? [] : AT_FIRST
    rules.always(
      FastProperty.LEFT,
      isRunning !== isEnded && open.join() === had.join(),
      isEnded ? "something is left of an ended process" : "a process has other descriptors",
      `the one of Worker ${worker} has [${open.join()}]`,
    )
  }
  story.parts.end(memory)
}
