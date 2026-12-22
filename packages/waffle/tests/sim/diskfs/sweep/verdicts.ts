import { ACCEPTED, type Accepted } from "./accepted.ts"
import { describeWrong } from "./answer-sweep.ts"
import type { ListedCall, PlannedWrong, SweepNote } from "./sweep-input.ts"

/** One wrong answer in one history. */
export interface Case {
  readonly history: string
  readonly plan: PlannedWrong
  /** Where it goes wrong: the interface and what was asked. */
  readonly call: string
  /** What is wrong with the answer. */
  readonly wrong: string
}

export const SweepVerdict = {
  /** A check failed. */
  CAUGHT: "caught",
  /** The answer turned out to be the right one after all. */
  RIGHT: "right",
  /** No check failed, and the list of accepted ones says why. */
  ACCEPTED: "accepted",
  /** No check failed. */
  MISSED: "missed",
  /** The run was stopped, or it failed before the wrong answer was given. It proves nothing. */
  INCOMPLETE: "incomplete",
  /** The run still asked for more after far too many calls. It was stopped, which proves nothing. */
  OUT_OF_CALLS: "ran out of calls",
} as const
export type SweepVerdict = (typeof SweepVerdict)[keyof typeof SweepVerdict]

export interface CaseResult {
  readonly verdict: SweepVerdict
  /** The check that failed, why the case is accepted, or what cut the run short. */
  readonly by?: string
}

/** What a run told the sweep. */
export interface Ran {
  /** Whether it came to its end. A run in which nothing can go on any more has, and fails. */
  readonly isComplete: boolean
  /** The check that failed. */
  readonly failed: string | undefined
  readonly detail?: string
  readonly notes: readonly SweepNote[]
}

const MET_LIMIT = "it was stopped at the limit of events"

/** Every wrong answer that `ran`, a run without one, leaves room for. It has to end and pass. */
export function casesIn(
  history: string,
  { isComplete, failed, detail, notes }: Ran,
): { readonly cases: readonly Case[]; readonly failed?: string } {
  if (!isComplete) return { cases: [], failed: MET_LIMIT }
  if (failed) return { cases: [], failed: `${failed}, ${detail}` }
  const cases = notes.flatMap((note) => {
    if (!("heard" in note)) return []
    const { life, side, call, name, wrongs } = JSON.parse(note.heard) as ListedCall
    return wrongs.map((wrong) => ({
      history,
      plan: { life, side, call, wrong },
      call: `${side} ${name}`,
      wrong: describeWrong(wrong),
    }))
  })
  return { cases }
}

/** What `ran`, the run with the wrong answer of `tried`, proves about the checks. */
export function verdictOf(tried: Case, { isComplete, failed, notes }: Ran): CaseResult {
  const { CAUGHT, RIGHT, MISSED, INCOMPLETE, OUT_OF_CALLS } = SweepVerdict
  if (notes.some((note) => "ranOut" in note)) return { verdict: OUT_OF_CALLS, by: failed }
  if (!isComplete) return { verdict: INCOMPLETE, by: MET_LIMIT }
  const answers = notes.flatMap((note) => ("answered" in note ? [note.answered] : []))
  const isWrong = answers.includes(true)
  if (failed) {
    if (isWrong || notes.some((note) => "given" in note)) return { verdict: CAUGHT, by: failed }
    return { verdict: INCOMPLETE, by: `${failed} before the wrong answer was given` }
  }
  if (answers.length === 0) return { verdict: INCOMPLETE, by: "the wrong answer was never given" }
  if (!isWrong) return { verdict: RIGHT }
  const accepted = acceptedFor(tried)
  if (accepted) return { verdict: SweepVerdict.ACCEPTED, by: accepted.why }
  return { verdict: MISSED }
}

export function acceptedFor({ history, call, wrong }: Case): Accepted | undefined {
  return ACCEPTED.find(
    (entry) =>
      entry.call.test(call) &&
      entry.wrong.test(wrong) &&
      (entry.history === undefined || entry.history.test(history)),
  )
}
