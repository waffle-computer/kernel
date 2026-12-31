/** Whoever looks at a file that it has open sees a whole one, whatever has happened to the program that changed it last. */
import type { Note, Rules } from "../../threads.ts"
import { PartRules } from "../rules.ts"
import { N, type OpenFilesPlan, pageOf } from "./plan.ts"

export const OpenFilesProperty = {
  /** No look at the tables finds that they contradict each other. */
  READABLE: "open-files.readable",
} as const
export const OpenFilesMoment = {
  /** The page has put back a change of the program, or has finished one. */
  UNDONE: "open-files.undone",
  FINISHED: "open-files.finished",
  /** The program was cut off in a change and has put that back by itself. */
  TIDIED: "open-files.tidied",
  STOPPED: "open-files.stopped",
  /** The page has looked at an open file afterwards. */
  SEEN: "open-files.seen-open",
  /** It keeps a file that waits for its contents. */
  KEEPS: "open-files.keeps",
  /** It has closed the file, and somebody else had the lock, so that the file still waits to be freed. */
  LEFT: "open-files.left-to-be-freed",
} as const

function moments(rules: Rules, { kind, a }: Note): void {
  if (kind === N.TIDIED) rules.sometimes(OpenFilesMoment.TIDIED)
  if (kind === N.STOPPED) rules.sometimes(OpenFilesMoment.STOPPED)
  if (kind === N.BURIED && a > 0) rules.sometimes(OpenFilesMoment.UNDONE)
  if (kind === N.BURIED && a < 0) rules.sometimes(OpenFilesMoment.FINISHED)
  if (kind === N.SAW_OPEN) rules.sometimes(OpenFilesMoment.SEEN)
  if (kind === N.KEEPS) rules.sometimes(OpenFilesMoment.KEEPS)
  if (kind === N.CLOSED && a !== 0) rules.sometimes(OpenFilesMoment.LEFT)
}
export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: OpenFilesPlan,
  memory: SharedArrayBuffer,
): void {
  const parts = new PartRules(rules, pageOf(plan))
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
    if (note.kind === (N.BURIED as number)) parts.buried(note.b)
    moments(rules, note)
  }
  parts.end(memory)
}
