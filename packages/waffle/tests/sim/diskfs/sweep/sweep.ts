import {
  OverrideDecisions,
  prepareSubject,
  runCase,
  Verdict,
  type RunReport,
  type Subject,
  type Suite,
} from "../../simulator.ts"
import { hostSuite } from "../host-suite.ts"
import { volumeSuite } from "../volume-suite.ts"
import { HISTORIES, type History } from "./histories.ts"
import { runRecovery } from "./recovery-run.ts"
import type { SweepInput, SweepNote } from "./sweep-input.ts"
import { casesIn, verdictOf, type Case, type CaseResult, type Ran } from "./verdicts.ts"

const SUITES = [volumeSuite, hostSuite] as readonly Suite[]
const SEED = 1n

/** The suites with their programs built, once for all histories. */
export class Sweep {
  private readonly subjects = new Map<string, Promise<Subject>>()

  /** Every wrong answer that this history leaves room for, unless it fails without one. */
  async casesOf(history: History): Promise<ReturnType<typeof casesIn>> {
    return casesIn(history.name, await this.run(history, {}))
  }

  async judge(tried: Case): Promise<CaseResult> {
    const history = HISTORIES.find(({ name }) => name === tried.history)!
    return verdictOf(tried, await this.run(history, { plan: tried.plan }))
  }

  private async run({ run }: History, sweep: SweepInput): Promise<Ran> {
    if (!run) return runRecovery(sweep)
    const suite = SUITES.find(({ name }) => name === run.suite)!
    const subject = await this.subjects.getOrInsertComputed(suite.name, () => prepareSubject(suite))
    const decisions = new OverrideDecisions(run.picks)
    const input = { ...run.input, sweep }
    return ranFrom(await runCase(subject, { seed: SEED, input, decisions }))
  }
}

export function ranFrom({ verdict, violation, lines }: RunReport): Ran {
  const { property: failed, cause, detail } = violation ?? {}
  const isComplete = verdict !== Verdict.INCOMPLETE
  return { isComplete, failed, detail: `${cause} ${detail}`, notes: notesIn(lines) }
}

const NOTES = ["heard", "given", "answered", "ranOut"] as const

function notesIn(lines: readonly string[]): readonly SweepNote[] {
  return lines.flatMap((line) => {
    const { notes = [] } = JSON.parse(line) as { readonly notes?: readonly object[] }
    return notes.filter((note): note is SweepNote => NOTES.some((name) => name in note))
  })
}
