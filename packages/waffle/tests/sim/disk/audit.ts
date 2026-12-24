import { DiskCheck } from "./checks.ts"
import { Outcome } from "./history.ts"
import { Known } from "./known.ts"
import type { Past, VolumeProgram } from "./tab.ts"
import type { Medium } from "./medium.ts"
import { hasOnlyTornRoot } from "./new-volume.ts"
import { canonicalEntry, EntryType, pictureOf } from "./picture.ts"
import { plainFile } from "./plain-file.ts"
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

/**
 * Mount a copy without any fault, read everything, and hold it against what may be there. Returns
 * the version that it shows, or nothing when it shows none that it may.
 */
export function audit(
  world: World,
  program: VolumeProgram,
  medium: Medium,
  options: AuditOptions,
): number | undefined {
  const { past, pages, clock } = options
  const file = plainFile(medium.copy())
  const found = everything(program, { pages, checkpointAt: Infinity, file, clock })
  const isOpen = typeof found !== "string"
  if (!isOpen && past.confirmed === 0 && hasOnlyTornRoot(program, medium, options, found)) {
    world.sometimes(Known.FIRST_RECORD_CUT)
    return undefined
  }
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
