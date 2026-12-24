import { linesOf, type AuditOptions } from "./audit.ts"
import type { VolumeProgram } from "./tab.ts"
import type { FoundEntry } from "./volume-program.ts"

/** Where a rescue puts what has lost its name. */
const LOST_AND_FOUND = "/lost+found"
/**
 * A rescue gives what is left. Commits can be missing from some place on, so each file may be from any time, but as a
 * whole. Of a file without a name the contents have to be some that a file once had. `others` are lines of what was
 * written after a gap, without this history. More commits can be missing among those. Should one of them have renamed a
 * file, the file still has its older name.
 */
export function wrongInRescue(
  program: VolumeProgram,
  found: readonly FoundEntry[],
  { past }: Pick<AuditOptions, "past">,
  others?: readonly string[],
): string | undefined {
  const old = Array.from({ length: past.latest + 1 }, (_, version) =>
    past.pictureAt(version).split("\n"),
  )
    .flat()
    .map(withoutCount)
  const known = old.concat((others ?? []).map(withoutCount))
  const lines = new Set(known)
  const contents = new Set(known.map(contentsOf))
  const [oldPaths, oldContents] = [new Set(old.map(pathOf)), new Set(old.map(contentsOf))]
  const canHaveOldName = (line: string): boolean =>
    others !== undefined && oldPaths.has(pathOf(line)) && oldContents.has(contentsOf(line))
  const read = linesOf(
    program,
    found.filter(({ errno }) => errno === 0),
  ).map(withoutCount)
  const extra = read.find((line) => {
    if (line.startsWith(`${LOST_AND_FOUND} `)) return false
    if (line.startsWith(LOST_AND_FOUND)) return !contents.has(contentsOf(line))
    return !lines.has(line) && !canHaveOldName(line)
  })
  return extra === undefined ? undefined : `shows ${extra}`
}
/** A file can lose one of its names and keep another. */
const withoutCount = (line: string): string => line.replace(/ with \d+ names,/, "")
/** A line of a picture without the path. */
const contentsOf = (line: string): string => line.slice(line.indexOf(" "))
const pathOf = (line: string): string => line.slice(0, line.indexOf(" "))

/** A commit that wrote one file, and all of it. */
export interface Commit {
  readonly group: number
  readonly path: string
  readonly line: string
  /** What the volume calls it. */
  readonly number: number
  /** The place of its name in the top directory. */
  readonly cookie: number | undefined
}
/** The commit whose name is gone because `lost+found` has its place now, see `Known.RESCUED_NAME_TAKEN`. */
export function withoutItsPlace(
  cookies: ReadonlyMap<string, number>,
  groups: readonly number[],
  commits: readonly Commit[],
): Commit | undefined {
  const taken = cookies.get(LOST_AND_FOUND.slice(1))
  if (taken === undefined) return undefined
  return commits.findLast(({ group, cookie }) => cookie === taken && groups.includes(group))
}
/**
 * What the rescue of the commits after a gap leaves out. `groups` are those that can be read, by their numbers. Whatever one of
 * them wrote has to be there, or be an error, unless a later one wrote to the same file. A number can have been given twice,
 * when nothing was left of the first commit with it, so one of the two will do. Nobody expects what `unplaced` wrote.
 */
export function leftOutOfRescue(
  program: VolumeProgram,
  found: readonly FoundEntry[],
  groups: readonly number[],
  commits: readonly Commit[],
  unplaced: Commit | undefined,
): string | undefined {
  const unread = found.filter(({ errno }) => errno !== 0).length
  const read = linesOf(
    program,
    found.filter(({ errno }) => errno === 0),
  )
  const there = new Set(read.map(withoutCount).map(contentsOf))
  const written = groups.map((group) => commits.filter((commit) => commit.group === group))
  const gone = written.filter((ones, index) => {
    const later = written.slice(index + 1).flat()
    const isOver = ones.some(({ path }) => later.some((other) => other.path === path))
    if (ones.length === 0 || isOver || ones.some((one) => one === unplaced)) return false
    return !ones.some(({ line }) => there.has(contentsOf(withoutCount(line))))
  })
  return gone.length > unread ? `is silent about ${gone[0]![0]!.line}` : undefined
}
