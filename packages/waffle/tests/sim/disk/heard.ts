import { expect } from "bun:test"
import { APART } from "../../../store/disk/flushes.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import type { RunReport } from "../engine.ts"
import type { CaseName } from "./cases.ts"
import { OpKind } from "./model.ts"
import { notesOf } from "./trace.ts"
import type { Interruption } from "./writer.ts"

const interrupted: Partial<Record<CaseName, OpKind>> = {
  "emptying-ends-between-two-steps": OpKind.EMPTY,
  "missing-contents-are-cut-to-a-part": OpKind.TRUNCATE,
  "update-ends-between-two-steps": OpKind.INSTALL,
  "cutting-ends-between-two-steps": OpKind.TRUNCATE,
}

const isInterruption = (note: unknown): note is Interruption =>
  typeof note === "object" && note !== null && "interrupted" in note

/**
 * Only these directed cases guarantee that shortening the file needs another step. `updatesAtOnce` when the first step of an update gives
 * the file its new length. Until its last step the file has some of the old length otherwise.
 */
export function expectInterruption(
  name: CaseName,
  report: RunReport,
  updatesAtOnce: boolean,
): void {
  const kind = interrupted[name]
  if (kind === undefined) return
  const stops = notesOf(report).filter(isInterruption)
  expect(stops).toHaveLength(1)
  const stop = stops[0]!
  expect(stop.interrupted).toBe(kind)
  if (updatesAtOnce && kind === OpKind.INSTALL) expect(stop.left).toBe(stop.wanted)
  else expect(stop.left).toBeGreaterThan(stop.wanted)
  expect(stop.left).toBeLessThan(stop.before)
}

/** What the programs of a case hear of their `fsync`s, and the page of a loss. */
export const Heard = { SAVED: "0", FAILED: "EIO", DOUBT: "the page hears of a loss" } as const
export type Heard = (typeof Heard)[keyof typeof Heard]
const { SAVED, FAILED, DOUBT } = Heard

const SAYS: readonly (readonly [pattern: RegExp, heard: Heard])[] = [
  [/^sync of state \d+ answers 0$/, SAVED],
  [/^sync: errno 29$/, FAILED],
  [/^the page hears that changes since /, DOUBT],
]

/** All of it, in order. */
export function heardIn(report: RunReport): readonly Heard[] {
  const texts = notesOf(report).filter((note) => typeof note === "string")
  return texts.flatMap((text) => SAYS.find(([pattern]) => pattern.test(text))?.[1] ?? [])
}

/**
 * What it has to be when a block of contents can't be written again. No other rule says that the page hears of it once in a tab at most.
 * Each case ends with a tab that makes one more change, and one that looks.
 */
export const heard: Partial<Record<CaseName, readonly Heard[]>> = {
  "commit-written-again-reads-twice": [SAVED, FAILED, SAVED, SAVED],
  "commit-written-again-stays-unreadable": [SAVED, FAILED, DOUBT, SAVED, SAVED, SAVED],
  "one-of-three-stays-unreadable": [SAVED, FAILED, DOUBT, SAVED, SAVED, SAVED],
  // At first one for each save that makes room between the two files.
  "first-of-two-files-stays-unreadable": Array.from(
    { length: 3 + APART },
    (): Heard => SAVED,
  ).concat([FAILED, DOUBT, SAVED, SAVED, SAVED]),
  "block-of-a-deleted-file-stays-unreadable": [SAVED, FAILED, DOUBT, SAVED, DOUBT, SAVED, DOUBT],
  "one-of-two-alike-comes-back": [SAVED, FAILED, DOUBT, SAVED, DOUBT, SAVED, DOUBT, SAVED, DOUBT],
  "saved-block-stays-unreadable": [SAVED, SAVED, SAVED, SAVED],
  "own-block-stays-unreadable": [SAVED, FAILED, FAILED, SAVED, SAVED],
  "own-block-stays-unreadable-after-the-log-came-again": [SAVED, FAILED, FAILED, SAVED, SAVED],
  "own-block-is-forgotten-after-the-log-came-again": [SAVED, FAILED, FAILED, SAVED, SAVED],
  // The second time that is a mount which goes back to an older commit.
  "newest-record-unread-when-only-that-one-confirms": [
    SAVED,
    FAILED,
    DOUBT,
    DOUBT,
    SAVED,
    SAVED,
    SAVED,
  ],
  // Here the block belongs to the last commit after the power cut too, so each mount says it.
  "own-commit-stays-unreadable": [SAVED, FAILED, FAILED, DOUBT, SAVED, DOUBT, SAVED, DOUBT],
  // Between the two doubts only the first `fsync` answers 0, and none says that the file of the first one is gone.
  "block-in-doubt-is-used-again-unasked": [
    SAVED,
    FAILED,
    DOUBT,
    SAVED,
    FAILED,
    DOUBT,
    SAVED,
    SAVED,
    SAVED,
  ],
  "own-block-like-one-in-doubt": [SAVED, FAILED, DOUBT, SAVED, FAILED, FAILED, DOUBT, SAVED, DOUBT],
  "unread-block-before-the-file-ends-for-good": [SAVED, DOUBT, SAVED, FAILED, SAVED],
  "own-block-comes-back": [SAVED, FAILED, SAVED, SAVED],
}

/** A call for the contents of a file, and what it answered: 0 or an errno. */
type Answered = readonly [kind: string, errno: number]
const CONTENTS = new RegExp(
  `^(?:meanwhile )?(${OpKind.ARRIVE}|${OpKind.READ}) .*?(?:: errno (\\d+))?$`,
)
/** All of them, in order. One that waits is there again each time it is made. */
export function answersIn(report: RunReport): readonly Answered[] {
  const answers: Answered[] = []
  for (const note of notesOf(report)) {
    if (typeof note !== "string") continue
    const [, kind, errno] = CONTENTS.exec(note) ?? []
    if (kind === undefined) continue
    // An error is noted after the call that it belongs to.
    if (errno !== undefined) answers.pop()
    answers.push([kind, Number(errno ?? 0)])
  }
  return answers
}
const WAITS: Answered = [OpKind.ARRIVE, StoreErrno.AGAIN]
const IS_READ: Answered = [OpKind.READ, 0]
/**
 * What it has to be in `contents-wait-for-room-on-a-full-disk`, where a refused write explains any errno. The program that waits hears
 * that the disk is full only from the core in Rust. With both, later reads find the contents.
 */
export const answersOnFullDisk = {
  TYPESCRIPT: [WAITS, WAITS, IS_READ, IS_READ],
  RUST: [WAITS, WAITS, [OpKind.ARRIVE, StoreErrno.NOSPC], IS_READ, IS_READ],
} as const satisfies Record<string, readonly Answered[]>
