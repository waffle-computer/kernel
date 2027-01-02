import { DiskCheck } from "./checks.ts"
import { Outcome, type Version } from "./history.ts"
import type { Past, VolumeProgram } from "./tab.ts"
import type { Loss } from "./doubt.ts"
import type { Medium } from "./medium.ts"
import type { LeftOut, Rejected } from "./left-out-commit.ts"
import { type Lacking, type Model, TOP } from "./model.ts"
import { canonicalEntry, EntryType, pictureOf } from "./picture.ts"
import { plainFile } from "./plain-file.ts"
import { type World } from "../engine.ts"
import { dateOf, type Span, spansOf } from "./states.ts"
import type { Clock, Facts, FoundEntry, MountOptions, Place } from "./volume-program.ts"

export interface AuditOptions {
  readonly past: Past
  readonly pages: number
  readonly clock: Clock
  /** The latest date before this turn, in ms since 1970. */
  readonly newest: number
  /** For a mount to which the device does not give all: which of its reads bring something. */
  readonly reads?: readonly boolean[]
  /** The blocks that it has not given. */
  readonly refused?: ReadonlySet<number>
  /** Those of them in which the disk does not have what the last commit has written there. */
  readonly unseen?: ReadonlySet<number>
  readonly leftOut?: LeftOut | undefined
  readonly rejected?: Rejected | undefined
}
const NO_BLOCKS: ReadonlySet<number> = new Set()

const CAUSES: Readonly<Record<Outcome, string>> = {
  [Outcome.ALLOWED]: "",
  [Outcome.LOST]: "a saved change is gone",
  [Outcome.UNKNOWN]: "a mount shows no state that ever was",
  [Outcome.DIFFERENT]: "a file has another number or time after a mount",
}

/** What a mount shows, when that is allowed. */
export interface Shown {
  readonly version: number
  /** The number of the last commit. */
  readonly group: number
  /** Since when it says that saved changes are missing. */
  readonly lostSince: number | undefined
  /** The disk says that too, after this commit. So every later mount that has it has to say so, until somebody has seen it. */
  readonly gapAt: number | undefined
  /** When the last change was made that it shows. Several states can look like that. */
  readonly changed: readonly Span[]
  /** The same for what was there before its last commit. */
  readonly before: readonly Span[]
  /** Where it has those of its pages that the disk may lose, or has lost. */
  readonly places: readonly Place[]
  /** The oldest version that it can be. Several can have all that it shows. */
  readonly oldest: number
  /** The pages of its last commit that are not on the disk. The device has refused their blocks, so the mount could not know. */
  readonly unseen: readonly Place[]
}

/**
 * Mount a copy, read everything, and hold it against what may be there. The device gives all of it, but for the `reads` of a mount
 * that it has refused. Returns the version that it shows, or nothing when it shows none that it may.
 */
export function audit(
  world: World,
  program: VolumeProgram,
  medium: Medium,
  options: AuditOptions,
): Shown | undefined {
  const {
    past,
    pages,
    clock,
    newest,
    reads,
    refused,
    unseen: hidden = NO_BLOCKS,
    leftOut,
  } = options
  const file = plainFile(medium.copy(), reads)
  const blocks = new Set(Array.from(medium.unsure).concat(Array.from(hidden)))
  const mounted = everything(program, { pages, checkpointAt: Infinity, file, clock }, blocks)
  if (typeof mounted === "string") {
    world.always(DiskCheck.OPENS, false, "a volume does not open", mounted)
    return undefined
  }
  const { found, facts, group, lostSince, places } = mounted
  const lacking = lackingIn(found)
  const unseen = places.filter(isOneOf(lacking, hidden))
  const heard = lackingBut(lacking, unseen)
  const asked = [
    pictureOf(linesOf(program, found)),
    (state: Model) => state.misses(facts),
    ({ picture, state }: Version<Model>) =>
      lacking.size === 0 ? picture : state.pictureWithout(lacking, medium, heard),
  ] as const
  const { outcome, version, detail } = past.judge(...asked)
  const isAllowed = outcome === Outcome.ALLOWED
  const same = isAllowed ? past.fitting(...asked) : [version].filter((one) => one >= 0)
  const latest = Math.max(newest, dateOf(clock))
  const changed = spansOf(past, same, latest)
  const before = spansOf(past, past.statesBefore(group, version), latest)
  // When the page has heard of a doubt with the time of an older gap, a mount that shows the same names and contents as then can tell of
  // the newer one. Another commit can look like that too.
  const shown = past.upTo(version).at(-1)?.picture
  const isSaid = ({ told, shown: then }: Loss): boolean =>
    told === lostSince || (told === past.lostSince && then === shown)
  // A volume tells of one gap only, the newest. So it says the time of an older one again only when there is no other.
  const isAgain = lostSince === past.lostSince
  // Before the page has heard of anything, there is no gap on a disk that keeps the order of flushes.
  const mayHaveGap = past.lostSince !== undefined || medium.gone.length > 0
  const gap = mayHaveGap ? program.gapAfter(plainFile(medium), group) : program.Gap.NONE
  const isTime = (ms: number): boolean =>
    (isAgain && gap !== program.Gap.COMMITS) ||
    isWithin(ms, timesToTell(program, medium, { group, changed, before }, refused))
  // Every flush that returned has reached this disk. So only what the page has heard of before can be missing.
  const hasReason =
    isAgain ||
    // Without its newest root record a volume may go back to an older commit, and says so.
    reads !== undefined ||
    lostSince === leftOut?.told ||
    // Among them are the blocks of a deleted file that was still open: the last commit names those too.
    medium.gone.some(isSaid)
  const isKnown = lostSince === undefined || (hasReason && isTime(lostSince))
  const which = found.filter(({ errno }) => errno !== 0)
  const why = isKnown
    ? ""
    : `it says that changes since ${lostSince} are missing\n${namesOf(which)}`
  world.always(DiskCheck.OPENS, isKnown, "a volume does not open", why)
  if (!isKnown) return undefined
  const gone = isAllowed ? [] : which.filter((entry) => !isExcused(entry, past, medium))
  world.always(DiskCheck.STATE, gone.length === 0, "contents are gone", namesOf(gone))
  if (gone.length > 0) return undefined
  world.always(DiskCheck.STATE, isAllowed, CAUSES[outcome], detail)
  if (!isAllowed) return undefined
  // A mount that can't read a record that says so only hears of a doubt, and the next one may read it.
  const newGapAt = gap === program.Gap.NONE || reads !== undefined ? undefined : group
  const isKept = past.gapAt !== undefined && past.gapAt <= group
  const gapAt = isKept ? past.gapAt : newGapAt
  const isUnseen = (): boolean =>
    program.isGapUnseen(plainFile(medium), group, refused ?? NO_BLOCKS)
  const isTold = gapAt === undefined || lostSince !== undefined || isUnseen()
  const silent = "what was saved is missing for certain, and the page hears nothing"
  world.always(DiskCheck.REPLIES, isTold, silent, `group ${group}`)
  if (!isTold) return undefined
  const [oldest = version] = same
  return { version, oldest, group, lostSince, gapAt, changed, before, places, unseen }
}

/**
 * Until when all changes are there for certain, as the page may hear it. Those of the last commit are not when contents of it are missing,
 * and also when the device has not given some of them and that makes the mount say something. `refused`: these blocks.
 */
export function timesToTell(
  program: VolumeProgram,
  medium: Medium,
  { group, changed, before }: Pick<Shown, "group" | "changed" | "before">,
  refused = NO_BLOCKS,
): readonly Span[] {
  const file = plainFile(medium)
  const pages = program.pagesIn(file, group)
  if (!pages) return changed.concat(before)
  return pages.some(({ block, isThere }) => !isThere || refused.has(block)) ? before : changed
}

const isOneOf =
  (lacking: Lacking, blocks: ReadonlySet<number>) =>
  ({ path, page, block }: Place): boolean =>
    blocks.has(block) && lacking.get(path)?.includes(page) === true
/** The rest without these pages. */
function lackingBut(lacking: Lacking, unseen: readonly Place[]): Lacking {
  const isUnseen = (path: string, page: number): boolean =>
    unseen.some((place) => place.path === path && place.page === page)
  const left = Array.from(
    lacking,
    ([path, pages]) => [path, pages.filter((page) => !isUnseen(path, page))] as const,
  )
  return new Map(left.filter(([, pages]) => pages.length > 0))
}

export const isWithin = (ms: number, spans: readonly Span[]): boolean =>
  spans.some(({ from, to }) => from <= ms && ms <= to)

const namesOf = (unread: readonly FoundEntry[]): string =>
  unread.map(({ path, errno }) => `${path}: errno ${errno}`).join(", ")
/** Whether a file lacks no more than the page has heard of. */
const isExcused = ({ path, lacks = [] }: FoundEntry, past: Past, medium: Medium): boolean =>
  past
    .upTo(past.latest)
    .slice(past.confirmed)
    .some(({ state }) => state.mayLack(path, lacks, medium))

const lackingIn = (found: readonly FoundEntry[]): Lacking =>
  new Map(found.flatMap(({ path, lacks }) => (lacks ? [[path, lacks] as const] : [])))

export function linesOf(program: VolumeProgram, found: readonly FoundEntry[]): string[] {
  const types = new Map<number, EntryType>([
    [program.FileType.FILE, EntryType.FILE],
    [program.FileType.DIR, EntryType.DIR],
    [program.FileType.LINK, EntryType.LINK],
  ])
  return found.map((entry) => canonicalEntry({ ...entry, type: types.get(entry.type)! }))
}

interface Mounted {
  readonly found: readonly FoundEntry[]
  /** What it says of each path, and of the top directory. */
  readonly facts: ReadonlyMap<string, Facts>
  /** The number of the last commit. */
  readonly group: number
  readonly lostSince: number | undefined
  readonly places: readonly Place[]
}
export function factsIn(
  found: readonly Pick<FoundEntry, "path" | "facts">[],
  top: Facts | undefined,
): ReadonlyMap<string, Facts> {
  if (!top) throw new Error("the top directory has no times")
  return new Map(found.map(({ path, facts }) => [path, facts] as const)).set(TOP, top)
}
function everything(
  program: VolumeProgram,
  options: MountOptions,
  blocks: ReadonlySet<number>,
): Mounted | string {
  try {
    const volume = program.mount(options)
    const { lostSince, group } = volume
    const all = volume.everything()
    const found = all.map((entry) => (entry.errno === 0 ? entry : volume.readable(entry)))
    return {
      found,
      facts: factsIn(found, volume.factsOf("/")),
      group,
      lostSince,
      places: volume.placesOf(all, blocks),
    }
  } catch (error) {
    return String(error)
  }
}
