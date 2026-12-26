import { DiskCheck } from "./checks.ts"
import { Outcome } from "./history.ts"
import type { Past, VolumeProgram } from "./tab.ts"
import type { Medium } from "./medium.ts"
import type { Lacking } from "./model.ts"
import { canonicalEntry, EntryType, pictureOf } from "./picture.ts"
import { plainFile } from "./plain-file.ts"
import { type World } from "../engine.ts"
import type { Clock, FoundEntry, MountOptions, Place } from "./volume-program.ts"

export interface AuditOptions {
  readonly past: Past
  readonly pages: number
  readonly clock: Clock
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
  /** Since when it says that saved changes are missing. */
  readonly lostSince: number | undefined
  /** Where it has those of its pages that the disk may lose, or has lost. */
  readonly places: readonly Place[]
}

/**
 * Mount a copy without any fault, read everything, and hold it against what may be there. Returns
 * the version that it shows, or nothing when it shows none that it may.
 */
export function audit(
  world: World,
  program: VolumeProgram,
  medium: Medium,
  options: AuditOptions,
): Shown | undefined {
  const { past, pages, clock } = options
  const file = plainFile(medium.copy())
  const mounted = everything(program, { pages, checkpointAt: Infinity, file, clock }, medium.unsure)
  if (typeof mounted === "string") {
    world.always(DiskCheck.OPENS, false, "a volume does not open", mounted)
    return undefined
  }
  const { found, lostSince, places } = mounted
  const facts = new Map(found.map((entry) => [entry.path, entry.facts] as const))
  const lacking = lackingIn(found)
  const { outcome, version, detail } = past.judge(
    pictureOf(linesOf(program, found)),
    (state) => state.misses(facts),
    lacking.size === 0 ? undefined : ({ state }) => state.pictureWithout(lacking, medium),
  )
  const isAllowed = outcome === Outcome.ALLOWED
  // Every flush that returned has reached this disk. So only what the page has heard of before can be missing.
  const doubts = version < 0 ? [] : past.stateAt(version).doubts(medium)
  const isKnown =
    lostSince === undefined ||
    lostSince === past.lostSince ||
    doubts.some(({ told, isGone }) => isGone && told === lostSince)
  const which = found.filter(({ errno }) => errno !== 0)
  const unread = which.map(({ path, errno }) => `${path}: errno ${errno}`).join(", ")
  const why = isKnown ? "" : `it says that changes since ${lostSince} are missing\n${unread}`
  world.always(DiskCheck.OPENS, isKnown, "a volume does not open", why)
  if (!isKnown) return undefined
  const isRead = isAllowed || lacking.size === 0
  world.always(DiskCheck.STATE, isRead, "contents are gone", isRead ? "" : unread)
  if (!isRead) return undefined
  world.always(DiskCheck.STATE, isAllowed, CAUSES[outcome], detail)
  return isAllowed ? { version, lostSince, places } : undefined
}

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
    const { lostSince } = volume
    const all = volume.everything()
    const found = all.map((entry) => (entry.errno === 0 ? entry : volume.readable(entry)))
    return { found, lostSince, places: volume.placesOf(all, blocks) }
  } catch (error) {
    return String(error)
  }
}
