/** Whoever looks at a file that it has open sees a whole one, whatever has happened to the program that changed it last. */
import { InodeField as I } from "../../../../kernel/tables/store.ts"
import type { Note, Rules } from "../../threads.ts"
import { PartRules } from "../rules.ts"
import { N, type OpenFilesPlan, PAGE, VICTIM } from "./plan.ts"
import { wrongInodesIn } from "./rows.ts"

export const OpenFilesProperty = {
  /** No look at the tables finds that they contradict each other. */
  READABLE: "open-files.readable",
  /** In the end every file that is open is there, and is in nobody's change. */
  THERE: "open-files.there",
} as const
export const OpenFilesMoment = {
  /** The page has put back a change of the program, or has finished one. */
  UNDONE: "open-files.undone",
  FINISHED: "open-files.finished",
  /** The program was cut off in a change and has put that back by itself. */
  TIDIED: "open-files.tidied",
  /** The page has looked at an open file afterwards. */
  SEEN: "open-files.seen-open",
  /** It keeps a file that waits for its contents, or one that nobody can open any more. */
  KEEPS: "open-files.keeps",
  KEEPS_NAMELESS: "open-files.keeps-one-without-a-name",
} as const

function moments(rules: Rules, { kind, a }: Note): void {
  if (kind === N.TIDIED) rules.sometimes(OpenFilesMoment.TIDIED)
  if (kind === N.BURIED && a > 0) rules.sometimes(OpenFilesMoment.UNDONE)
  if (kind === N.BURIED && a < 0) rules.sometimes(OpenFilesMoment.FINISHED)
  if (kind === N.SAW_OPEN) rules.sometimes(OpenFilesMoment.SEEN)
  if (kind === N.KEEPS) rules.sometimes(OpenFilesMoment.KEEPS)
  if (kind === N.KEEPS && a === 0) rules.sometimes(OpenFilesMoment.KEEPS_NAMELESS)
}
export function check(
  rules: Rules,
  notes: readonly Note[],
  _plan: OpenFilesPlan,
  memory: SharedArrayBuffer,
): void {
  const parts = new PartRules(rules, PAGE)
  const broken = notes.find(({ kind }) => kind === (N.BROKEN as number))
  rules.always(
    OpenFilesProperty.READABLE,
    broken === undefined,
    "a look at the files says that the tables are broken",
    broken && `actor ${broken.actor} at step ${broken.step}: place ${broken.a}, row ${broken.b}`,
  )
  // Nothing else holds in a system that is over.
  if (broken) return
  for (const note of notes) {
    parts.add(note)
    if (note.kind === (N.BURIED as number)) parts.buried(VICTIM)
    moments(rules, note)
  }
  const [wrong] = wrongInodesIn(memory)
  rules.always(OpenFilesProperty.THERE, wrong === undefined, "an open file is lost", wrong)
  parts.end(memory)
}
