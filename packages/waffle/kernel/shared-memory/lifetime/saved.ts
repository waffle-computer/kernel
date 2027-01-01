/** What was saved of a program whose memory another one has used, and which now has mappings in it. */
import { MapFlag } from "../calls.ts"
import { ABSENT, type NotedProgram, StoreNotes } from "../exchange/contract.ts"
import type { MappedImage, SavedMemory } from "./contract.ts"
import type { Row } from "./rows.ts"

interface Stretch {
  readonly from: number
  readonly end: number
}

/** Of the header only the bounds. Which rooms there are comes from what was saved, as the rooms themselves do. */
const BOUNDS_BYTES = 8

/** The copies, their twins and the notes that belong to the memory and not to who runs in it. */
export function sharedStretches(
  { exports }: Pick<MappedImage, "exports">,
  rows: readonly Row[],
): readonly Stretch[] {
  // One without `Filled` gets all of its bytes before anybody runs, and in a new memory the notes come from what was saved.
  const filled = rows.filter(({ map }) => map.flags & MapFlag.Filled)
  if (filled.length === 0) return []
  const copies = filled.flatMap(({ map: { copy, twin, bytes } }) =>
    [copy, twin].filter((at) => at !== ABSENT).map((from) => ({ from, end: from + bytes })),
  )
  const { store_notes } = exports as Partial<NotedProgram>
  if (!store_notes) return copies
  const notes = store_notes.value >>> 0
  return copies.concat(
    { from: notes + StoreNotes.low, end: notes + StoreNotes.low + BOUNDS_BYTES },
    { from: notes, end: notes + StoreNotes.bytes },
  )
}

/**
 * Puts what is in the memory now into the copy that was saved before, so that putting this back changes nothing there. Such
 * a stretch can reach over the end of a saved range, or lie outside all of them.
 */
export function keepLive(
  { bytes, ranges }: Pick<SavedMemory, "bytes" | "ranges">,
  live: Uint8Array,
  stretches: readonly Stretch[],
): void {
  let start = 0
  for (const range of ranges) {
    for (const stretch of stretches) {
      const from = Math.max(range.from, stretch.from)
      const end = Math.min(range.end, stretch.end)
      if (from < end) bytes.set(live.subarray(from, end), start + from - range.from)
    }
    start += range.end - range.from
  }
}
