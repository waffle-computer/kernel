import { DiskCheck } from "./checks.ts"
import { Outcome } from "./history.ts"
import { Known } from "./known.ts"
import type { Past, VolumeProgram } from "./tab.ts"
import type { Medium } from "./medium.ts"
import { canonicalEntry, EntryType, pictureOf } from "./picture.ts"
import { type World } from "../engine.ts"
import type { Clock, FoundEntry, MountOptions } from "./volume-program.ts"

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

/** What a mount says of a file without anything that a volume has. */
const NOT_A_VOLUME = "Error: this file is not a volume"

/**
 * Mount a copy without any fault, read everything, and hold it against what may be there. Returns
 * the version that it shows, or nothing when it shows none that it may.
 */
export function audit(
  world: World,
  program: VolumeProgram,
  medium: Medium,
  { past, pages, clock }: AuditOptions,
): number | undefined {
  const file = plainFile(medium.copy())
  const found = everything(program, { pages, checkpointAt: Infinity, file, clock })
  if (found === NOT_A_VOLUME && past.confirmed === 0) {
    world.sometimes(Known.FIRST_RECORD_CUT)
    return undefined
  }
  const isOpen = typeof found !== "string"
  world.always(DiskCheck.OPENS, isOpen, "a volume does not open", isOpen ? "" : found)
  if (!isOpen) return undefined
  const unread = found.filter(({ errno }) => errno !== 0)
  const which = unread.map(({ path, errno }) => `${path}: errno ${errno}`).join(", ")
  world.always(DiskCheck.STATE, unread.length === 0, "contents are gone", which)
  if (unread.length > 0) return undefined
  const facts = new Map(found.map((entry) => [entry.path, entry.facts] as const))
  const { outcome, version, detail } = past.judge(pictureOf(linesOf(program, found)), (state) =>
    state.misses(facts),
  )
  world.always(DiskCheck.STATE, outcome === Outcome.ALLOWED, CAUSES[outcome], detail)
  return outcome === Outcome.ALLOWED ? version : undefined
}

export function linesOf(program: VolumeProgram, found: readonly FoundEntry[]): string[] {
  const types = new Map<number, EntryType>([
    [program.FileType.FILE, EntryType.FILE],
    [program.FileType.DIR, EntryType.DIR],
    [program.FileType.LINK, EntryType.LINK],
  ])
  return found.map((entry) => canonicalEntry({ ...entry, type: types.get(entry.type)! }))
}

function everything(program: VolumeProgram, options: MountOptions): FoundEntry[] | string {
  try {
    const volume = program.mount(options)
    // Every flush that returned has reached this disk.
    if (volume.lostSince !== undefined) return "it says that saved changes are missing"
    return volume.everything()
  } catch (error) {
    return String(error)
  }
}

/** A healthy file on `medium`. */
export function plainFile(medium: Medium): MountOptions["file"] {
  return {
    read: (into, { at }) => medium.read(into, at),
    write: (from, { at }) => {
      medium.write(from, at)
      return from.length
    },
    flush: () => medium.flush(),
    getSize: () => medium.size,
    truncate: (size) => medium.resize(size),
    close: () => {},
    isLost: false,
    isCurrent: () => Promise.resolve(true),
    reopen: () => Promise.resolve(true),
  }
}
