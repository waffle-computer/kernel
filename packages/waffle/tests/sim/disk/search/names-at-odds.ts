/** Whether the disk and the memory agree about each name of a folder. The audits look at the tables alone, or at the disk alone. */

export interface SavedName {
  readonly name: string
  /** The number of the file or folder that it leads to. */
  readonly file: number
}
export interface NameInMemory extends SavedName {
  /** The disk has not heard of it, or not of its last change. */
  readonly isUnsaved: boolean
}
/** All names of one folder, by their cookies. A folder never gives the same one to a second name. */
export interface FolderNames {
  readonly folder: number
  /** How many names it says that it has. */
  readonly count: number
  readonly onDisk: ReadonlyMap<number, SavedName>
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
  { name, file }: SavedName,
): string | undefined {
  const here = inMemory.get(cookie)
  const canCome = away.has(cookie)
  if (here && canCome) return "is in memory and away"
  if (here && here.name !== name) return `is ${here.name} in memory`
  if (here) return here.file === file ? undefined : `is file ${here.file} in memory, not ${file}`
  if (removed.has(cookie)) return canCome ? "is removed and can come back" : undefined
  return canCome ? undefined : "is lost"
}

/** Each name is either in memory or away and leads to the same file, no name is missing, and none is there twice. */
export function namesAtOdds(names: FolderNames): readonly string[] {
  const { folder, count, onDisk, inMemory, away } = names
  const bad: string[] = []
  const say = (cookie: number, name: string, what: string): void =>
    void bad.push(`${name} (${cookie}) of folder ${folder} ${what}`)
  for (const [cookie, saved] of onDisk) {
    const problem = problemOnDisk(names, cookie, saved)
    if (problem !== undefined) say(cookie, saved.name, problem)
  }
  const texts = new Set(Array.from(away, (cookie) => onDisk.get(cookie)?.name))
  for (const [cookie, { name, isUnsaved }] of inMemory) {
    if (!isUnsaved && !onDisk.has(cookie)) say(cookie, name, "counts as saved and is not")
    if (texts.has(name) && !away.has(cookie)) say(cookie, name, "is there twice")
    texts.add(name)
  }
  const has = inMemory.size + away.size
  if (count !== has) bad.push(`folder ${folder} counts ${count} names, and has ${has}`)
  return bad
}
