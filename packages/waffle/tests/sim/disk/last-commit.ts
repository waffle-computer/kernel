import { Known } from "./known.ts"
import type { Medium } from "./medium.ts"
import { plainFile } from "./plain-file.ts"
import type { VolumeProgram } from "./tab.ts"
import type { FoundEntry } from "./volume-program.ts"

/** Whose page is missing of those that the last commit has written. */
export const Lacks = {
  /** A file whose contents are still being brought, so that nobody reads what is there of them. */
  PAGES_TO_COME: "pages to come",
  /** A file that was deleted while a program had it open. After a mount nobody has. */
  NO_NAME: "pages of a file without a name",
  /** A file that has a name and all of its contents. */
  CONTENTS: "contents",
  /** None of these. */
  OTHER: "other pages",
} as const
export type Lacks = (typeof Lacks)[keyof typeof Lacks]

/** Worked out from the file and from the names that a mount shows, and not from what the mount says of it. See `pagesIn`. */
export function lackingIn(
  program: VolumeProgram,
  medium: Medium,
  group: number,
  found: readonly FoundEntry[],
): ReadonlySet<Lacks> | undefined {
  const hurt = program.hurtIn(plainFile(medium.copy()), group)
  if (!hurt) return undefined
  const files = new Set(hurt.map(({ file }) => file))
  const named = numbersOf(found)
  const toCome = numbersOf(found.filter(({ elsewhere }) => elsewhere !== undefined))
  const unread = numbersOf(found.filter(({ errno }) => errno !== 0))
  const lacks = (number: number): Lacks => {
    if (!named.has(number)) return Lacks.NO_NAME
    if (toCome.has(number)) return Lacks.PAGES_TO_COME
    return unread.has(number) ? Lacks.CONTENTS : Lacks.OTHER
  }
  return new Set(Array.from(files, lacks))
}
const numbersOf = (entries: readonly FoundEntry[]): ReadonlySet<number> =>
  new Set(entries.map(({ facts }) => facts.number))

const KNOWN: Partial<Record<Lacks, string>> = {
  [Lacks.PAGES_TO_COME]: Known.PAGES_TO_COME,
  [Lacks.NO_NAME]: Known.PAGES_WITHOUT_NAME,
}
/** Why a mount says that something is missing although nothing is. Empty when one of the missing pages is no known reason. */
export function knownReasons(lacks: Iterable<Lacks> = []): readonly string[] {
  const reasons = Array.from(lacks, (one) => KNOWN[one])
  return reasons.every((reason) => reason !== undefined) ? reasons : []
}
