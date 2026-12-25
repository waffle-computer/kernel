import type { Medium } from "./medium.ts"
import { plainFile } from "./plain-file.ts"
import type { VolumeProgram } from "./tab.ts"
import type { FoundEntry } from "./volume-program.ts"

/** Whose pages are missing of those that the last commit has written. */
export const Lacks = {
  NOTHING: "nothing",
  /** Only files whose contents are still being brought, so that nobody reads what is there of them. */
  PAGES_TO_COME: "pages to come",
  /** A file that has a name and all of its contents. */
  CONTENTS: "contents",
  /** Neither of these: a file without a name. */
  OTHER: "other pages",
} as const
export type Lacks = (typeof Lacks)[keyof typeof Lacks]

/** Worked out from the file and from the names that a mount shows, and not from what the mount says of it. */
export function lackingIn(
  program: VolumeProgram,
  medium: Medium,
  group: number,
  found: readonly FoundEntry[],
): Lacks {
  const hurt = Array.from(program.filesHurtIn(plainFile(medium.copy()), group))
  if (hurt.length === 0) return Lacks.NOTHING
  const toCome = numbersOf(found.filter(({ elsewhere }) => elsewhere !== undefined))
  if (hurt.every((number) => toCome.has(number))) return Lacks.PAGES_TO_COME
  const unread = numbersOf(found.filter(({ errno }) => errno !== 0))
  return hurt.some((number) => unread.has(number)) ? Lacks.CONTENTS : Lacks.OTHER
}
const numbersOf = (entries: readonly FoundEntry[]): ReadonlySet<number> =>
  new Set(entries.map(({ facts }) => facts.number))
