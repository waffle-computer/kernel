import {
  OverrideDecisions,
  prepareSubject,
  runCase,
  type RunReport,
  type Subject,
  type Suite,
} from "../../simulator.ts"
import { hostSuite } from "../host-suite.ts"
import { volumeSuite } from "../volume-suite.ts"
import { ACCEPTED, type Accepted } from "./accepted.ts"
import { describeWrong } from "./answer-sweep.ts"
import { HISTORIES, type History } from "./histories.ts"
import { runRecovery, type Ran } from "./recovery-run.ts"
import type { ListedCall, PlannedWrong, SweepInput, SweepNote } from "./sweep-input.ts"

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
  /** The answer was never given, or the run did not end. It proves nothing. */
  INCOMPLETE: "incomplete",
} as const
export type SweepVerdict = (typeof SweepVerdict)[keyof typeof SweepVerdict]

export interface CaseResult {
  readonly verdict: SweepVerdict
  /** The check that failed, or why the case is accepted. */
  readonly by?: string
}

const SUITES = [volumeSuite, hostSuite] as readonly Suite[]
const SEED = 1n

/** The suites with their programs built, once for all histories. */
export class Sweep {
  private readonly subjects = new Map<string, Promise<Subject>>()

  /** Every wrong answer that this history leaves room for, unless it fails without one. */
  async casesOf(history: History): Promise<{ cases: readonly Case[]; failed?: string }> {
    const { failed, detail, notes } = await this.run(history, {})
    if (failed) return { cases: [], failed: `${failed}, ${detail}` }
    const cases = notes.flatMap((note) => {
      if (!("heard" in note)) return []
      const { life, side, call, name, wrongs } = JSON.parse(note.heard) as ListedCall
      return wrongs.map((wrong) => ({
        history: history.name,
        plan: { life, side, call, wrong },
        call: `${side} ${name}`,
        wrong: describeWrong(wrong),
      }))
    })
    return { cases }
  }

  async judge(tried: Case): Promise<CaseResult> {
    const history = HISTORIES.find(({ name }) => name === tried.history)!
    const { failed, notes } = await this.run(history, { plan: tried.plan })
    if (failed) return { verdict: SweepVerdict.CAUGHT, by: failed }
    const answers = notes.flatMap((note) => ("answered" in note ? [note.answered] : []))
    if (answers.length === 0) return { verdict: SweepVerdict.INCOMPLETE }
    if (!answers.includes(true)) return { verdict: SweepVerdict.RIGHT }
    const accepted = acceptedFor(tried)
    if (accepted) return { verdict: SweepVerdict.ACCEPTED, by: accepted.why }
    return { verdict: SweepVerdict.MISSED }
  }

  private async run({ run }: History, sweep: SweepInput): Promise<Ran> {
    if (!run) return runRecovery(sweep)
    const suite = SUITES.find(({ name }) => name === run.suite)!
    const subject = await this.subjects.getOrInsertComputed(suite.name, () => prepareSubject(suite))
    const decisions = new OverrideDecisions(run.picks)
    const input = { ...run.input, sweep }
    const report = await runCase(subject, { seed: SEED, input, decisions })
    const { property: failed, cause, detail } = report.violation ?? {}
    return { failed, detail: `${cause} ${detail}`, notes: notesOf(report) }
  }
}

export function acceptedFor({ history, call, wrong }: Case): Accepted | undefined {
  return ACCEPTED.find(
    (entry) =>
      entry.call.test(call) &&
      entry.wrong.test(wrong) &&
      (entry.history === undefined || entry.history.test(history)),
  )
}

function notesOf({ lines }: RunReport): readonly SweepNote[] {
  return lines.flatMap((line) => {
    const { notes = [] } = JSON.parse(line) as { readonly notes?: readonly object[] }
    return notes.filter((note): note is SweepNote => "heard" in note || "answered" in note)
  })
}
