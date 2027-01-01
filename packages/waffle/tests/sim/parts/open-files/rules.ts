/** Whoever looks at a file that it has open sees a whole one, whatever has happened to the program that changed it last. */
import { Happened, type Note, type Rules } from "../../threads.ts"
import { PartRules } from "../rules.ts"
import { fileOf, LATE_ROW, N, type OpenFilesPlan, pageOf } from "./plan.ts"

export const OpenFilesProperty = {
  /** No look at the tables finds that they contradict each other. */
  READABLE: "open-files.readable",
  /** What the page has open is the file that it has opened, and not another one that has come into its row. */
  SAME: "open-files.the-same-file",
  /** The page touches what a program had only once that is proven gone. */
  GONE: "open-files.gone-before-its-burial",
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
  if (kind === N.CLOSED && a === LATE_ROW) rules.sometimes(OpenFilesMoment.LEFT)
}
/**
 * Before all other rules: what a Worker still does after its burial can break any of them, and then one of those would say what is
 * wrong, and not that it lived.
 */
function checkBurials(rules: Rules, notes: readonly Note[]): void {
  const gone = new Set<number>()
  let early: Note | undefined
  for (const note of notes) {
    if (note.kind === (Happened.DIED as number)) gone.add(note.actor)
    if (note.kind === (N.BURIED as number) && !gone.has(note.b)) early ??= note
  }
  rules.always(
    OpenFilesProperty.GONE,
    early === undefined,
    "the page has buried a program that was not gone",
    early && `actor ${early.b} at step ${early.step}`,
  )
}
export function check(
  rules: Rules,
  notes: readonly Note[],
  plan: OpenFilesPlan,
  memory: SharedArrayBuffer,
): void {
  checkBurials(rules, notes)
  const parts = new PartRules(rules, pageOf(plan))
  // In the order in which it happened, so the first rule that is broken says what went wrong, and not what came of that.
  for (const note of notes) {
    // Nothing else holds in a system that is over.
    if (note.kind === (N.BROKEN as number)) return tellBroken(rules, note)
    parts.add(note)
    if (note.kind === (N.BURIED as number)) parts.buried(note.b)
    if (note.kind === (N.SAW_OPEN as number)) checkFile(rules, note)
    moments(rules, note)
  }
  rules.always(OpenFilesProperty.READABLE, true, "")
  parts.end(memory)
}
function checkFile(rules: Rules, { step, a, b }: Note): void {
  rules.always(
    OpenFilesProperty.SAME,
    b === fileOf(a),
    "the page sees another file than the one that it has opened",
    `at step ${step}: file ${b} and not ${fileOf(a)}`,
  )
}
function tellBroken(rules: Rules, { actor, step, a, b }: Note): void {
  rules.always(
    OpenFilesProperty.READABLE,
    false,
    "a look at the files says that the tables are broken",
    `actor ${actor} at step ${step}: place ${a}, row ${b}`,
  )
}
