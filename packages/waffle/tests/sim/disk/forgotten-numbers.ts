import { NUMBERS_LEFT_OUT } from "../../../store/disk/segment-log.ts"
import type { AuditOptions } from "./audit.ts"
import { haveStayed } from "./left-out-commit.ts"
import type { Medium } from "./medium.ts"
import { plainFile } from "./plain-file.ts"
import type { Past, VolumeProgram } from "./tab.ts"

const numbersFrom = (past: Past, first: number): ReadonlySet<number> =>
  new Set(
    past
      .upTo(past.latest)
      .slice(first)
      .flatMap(({ state }) => state.numbers()),
  )

/**
 * Which numbers of `missing` files the store can give again only because of `Known.NUMBERS_FORGOTTEN`. A start has left out a commit
 * whose contents are missing, and that commit is wiped. The missing files came after that. Nothing on the disk, as the power cut has
 * left it in `medium`, tells of numbers as high as theirs, and a start that leaves out as many as it should comes to them again.
 */
export function forgottenOf(
  program: VolumeProgram,
  medium: Medium,
  { past, rejected }: Pick<AuditOptions, "past" | "rejected">,
  missing: readonly number[],
): readonly number[] {
  if (!rejected || missing.length === 0 || haveStayed(medium, rejected)) return []
  const older = numbersFrom(rejected.past, 0)
  const since = numbersFrom(past, past.sharedWith(rejected.past))
  const first = program.nextNumber(plainFile(medium)) + NUMBERS_LEFT_OUT
  return missing.filter((number) => number >= first && since.has(number) && !older.has(number))
}
