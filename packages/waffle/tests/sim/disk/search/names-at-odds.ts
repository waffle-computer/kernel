/** Whether the disk and the memory agree about each name of a folder. The audits look at the tables alone, or at the disk alone. */

export interface NameInMemory {
  readonly name: string
  /** The disk has not heard of it, or not of its last change. */
  readonly isUnsaved: boolean
}
/** All names of one folder, by their cookies. A folder never gives the same one to a second name. */
export interface FolderNames {
  readonly folder: number
  /** How many names it says that it has. */
  readonly count: number
  readonly onDisk: ReadonlyMap<number, string>
  readonly inMemory: ReadonlyMap<number, NameInMemory>
  /** Nobody finds these any more, but the disk still has them. */
  readonly removed: ReadonlySet<number>
  /** These come from the disk when somebody asks for them. */
  readonly away: ReadonlySet<number>
}

/** What is wrong with a name that the disk has. */
function problemOnDisk(
  { inMemory, removed, away }: FolderNames,
  cookie: number,
  name: string,
): string | undefined {
  const here = inMemory.get(cookie)
  const canCome = away.has(cookie)
  if (here && canCome) return "is in memory and away"
  if (here) return here.name === name ? undefined : `is ${here.name} in memory`
  if (removed.has(cookie)) return canCome ? "is removed and can come back" : undefined
  return canCome ? undefined : "is lost"
}

/** Each name is either in memory or away, and no name is missing. */
export function namesAtOdds(names: FolderNames): readonly string[] {
  const { folder, count, onDisk, inMemory, away } = names
  const bad: string[] = []
  const say = (cookie: number, name: string, what: string): void =>
    void bad.push(`${name} (${cookie}) of folder ${folder} ${what}`)
  for (const [cookie, name] of onDisk) {
    const problem = problemOnDisk(names, cookie, name)
    if (problem !== undefined) say(cookie, name, problem)
  }
  for (const [cookie, { name, isUnsaved }] of inMemory)
    if (!isUnsaved && !onDisk.has(cookie)) say(cookie, name, "counts as saved and is not")
  const has = inMemory.size + away.size
  if (count !== has) bad.push(`folder ${folder} counts ${count} names, and has ${has}`)
  return bad
}
