import { DiskCheck } from "./checks.ts"
import { Outcome, type Version } from "./history.ts"
import type { Past, VolumeProgram } from "./tab.ts"
import type { Loss } from "./doubt.ts"
import type { Medium } from "./medium.ts"
import type { LeftOut } from "./left-out-commit.ts"
import type { Lacking, Model } from "./model.ts"
import { canonicalEntry, EntryType, pictureOf } from "./picture.ts"
import { plainFile } from "./plain-file.ts"
import { type World } from "../engine.ts"
import { dateOf, type Span, spansOf } from "./states.ts"
import type { Clock, FoundEntry, MountOptions, Place } from "./volume-program.ts"

export interface AuditOptions {
  readonly past: Past
  readonly pages: number
  readonly clock: Clock
  /** The latest date before this turn, in ms since 1970. */
  readonly newest: number
  /** For a mount to which the device does not give all: which of its reads bring something. */
  readonly reads?: readonly boolean[]
  readonly leftOut?: LeftOut | undefined
}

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
  /** When the last change was made that it shows. Several states can look like that. */
  readonly changed: readonly Span[]
  /** Where it has those of its pages that the disk may lose, or has lost. */
  readonly places: readonly Place[]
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
  const { past, pages, clock, newest, reads, leftOut } = options
  const file = plainFile(medium.copy(), reads)
  const mounted = everything(program, { pages, checkpointAt: Infinity, file, clock }, medium.unsure)
  if (typeof mounted === "string") {
    world.always(DiskCheck.OPENS, false, "a volume does not open", mounted)
    return undefined
  }
  const { found, group, lostSince, places } = mounted
  const facts = new Map(found.map((entry) => [entry.path, entry.facts] as const))
  const lacking = lackingIn(found)
  const asked = [
    pictureOf(linesOf(program, found)),
    (state: Model) => state.misses(facts),
    (known: Version<Model>) =>
      lacking.size === 0 ? known.picture : known.state.pictureWithout(lacking, medium),
  ] as const
  const { outcome, version, detail } = past.judge(...asked)
  const isAllowed = outcome === Outcome.ALLOWED
  // A volume tells of one gap only, the newest. When the page has heard of a doubt with the time of an older gap, a mount that shows
  // the same names and contents as then can say the time of the last change that is left. Another commit can look like that too.
  const shown = past.upTo(version).at(-1)?.picture
  const same = isAllowed ? past.fitting(...asked) : [version].filter((one) => one >= 0)
  const changed = spansOf(past, same, Math.max(newest, dateOf(clock)))
  const isOwnTime = (ms: number): boolean => isWithin(ms, changed)
  const isSaid = (loss: Loss, ms: number): boolean =>
    loss.told === ms || (loss.told === past.lostSince && loss.shown === shown && isOwnTime(ms))
  // Every flush that returned has reached this disk. So only what the page has heard of before can be missing.
  const doubts = version < 0 ? [] : past.stateAt(version).doubts(medium)
  const isKnown =
    lostSince === undefined ||
    lostSince === past.lostSince ||
    // Without its newest root record a volume may go back to an older commit, and says so.
    ((reads !== undefined || lostSince === leftOut?.told) && isOwnTime(lostSince)) ||
    doubts.some((loss) => loss.isGone && isSaid(loss, lostSince)) ||
    // The last commit also names the blocks of a deleted file that was still open.
    (medium.gone.some((loss) => isSaid(loss, lostSince)) && isOwnTime(lostSince))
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
  return isAllowed ? { version, group, lostSince, changed, places } : undefined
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
  readonly group: number
  readonly lostSince: number | undefined
  readonly places: readonly Place[]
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
    return { found, group, lostSince, places: volume.placesOf(all, blocks) }
  } catch (error) {
    return String(error)
  }
}
