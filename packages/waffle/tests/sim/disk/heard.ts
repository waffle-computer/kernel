import type { RunReport } from "../engine.ts"
import type { CaseName } from "./cases.ts"
import { notesOf } from "./trace.ts"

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
  "first-of-two-files-stays-unreadable": [SAVED, FAILED, DOUBT, SAVED, SAVED, SAVED],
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
