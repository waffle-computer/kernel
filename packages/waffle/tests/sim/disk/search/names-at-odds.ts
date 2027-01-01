/** Whether the disk, the memory and what says which names are away agree about a folder. */

export const AwayKind = {
  /** All names of the folder are in memory. */
  NONE: "none",
  /** None is. */
  ALL: "all",
  /** A table has an entry for each name that is not in memory. The kernel has no such table yet, so only the tests of this file make one. */
  TABLE: "table",
} as const
export type Away =
  | { readonly kind: typeof AwayKind.NONE }
  | { readonly kind: typeof AwayKind.ALL; readonly count: number }
  | {
      readonly kind: typeof AwayKind.TABLE
      /** The hash of each name that is away. */
      readonly entries: ReadonlyMap<number, number>
    }
export interface NameOnDisk {
  readonly name: string
  readonly hash: number
}
export interface NameInMemory {
  readonly name: string
  /** The disk has not heard of it, or not of its last change. */
  readonly isUnsaved: boolean
}
/** All names of one folder, by their cookies. A folder never gives the same one to a second name. */
export interface FolderNames {
  readonly folder: number
  readonly onDisk: ReadonlyMap<number, NameOnDisk>
  readonly inMemory: ReadonlyMap<number, NameInMemory>
  /** Nobody finds these any more, but the disk still has them. */
  readonly removed: ReadonlySet<number>
  readonly away: Away
}

/** Whether a name can come from the disk when somebody asks for it. */
function isAway(away: Away, cookie: number): boolean {
  if (away.kind === AwayKind.TABLE) return away.entries.has(cookie)
  return away.kind === AwayKind.ALL
}
/** What is wrong with a name that the disk has. */
function problemOnDisk(
  { inMemory, removed, away }: FolderNames,
  cookie: number,
  { name, hash }: NameOnDisk,
): string | undefined {
  const here = inMemory.get(cookie)
  const canCome = isAway(away, cookie)
  if (here && canCome) return "is in memory and away"
  if (here) return here.name === name ? undefined : `is ${here.name} in memory`
  if (removed.has(cookie)) return canCome ? "is removed and can come back" : undefined
  if (!canCome) return "is lost"
  const isOther = away.kind === AwayKind.TABLE && away.entries.get(cookie) !== hash
  return isOther ? "is away with the hash of another name" : undefined
}

/** Each name is either in memory or away, and no name is missing. */
export function namesAtOdds(names: FolderNames): readonly string[] {
  const { folder, onDisk, inMemory, away } = names
  const bad: string[] = []
  const say = (cookie: number, name: string, what: string): void =>
    void bad.push(`${name} (${cookie}) of folder ${folder} ${what}`)
  for (const [cookie, name] of onDisk) {
    const problem = problemOnDisk(names, cookie, name)
    if (problem !== undefined) say(cookie, name.name, problem)
  }
  for (const [cookie, { name, isUnsaved }] of inMemory)
    if (!isUnsaved && !onDisk.has(cookie)) say(cookie, name, "counts as saved and is not")
  if (away.kind === AwayKind.ALL && away.count !== onDisk.size)
    bad.push(`folder ${folder} counts ${away.count} names that are away, and not ${onDisk.size}`)
  if (away.kind !== AwayKind.TABLE) return bad
  for (const cookie of away.entries.keys())
    if (!onDisk.has(cookie)) say(cookie, "a name", "is away, and the disk does not have it")
  return bad
}
