import type { AuditOptions } from "./audit.ts"
import { type Medium, ROOT_BYTES } from "./medium.ts"
import { plainFile } from "./plain-file.ts"
import type { VolumeProgram } from "./tab.ts"

const BLOCK = 4096
/** All that a mount can say of a volume without a whole root record. */
const REFUSALS: readonly string[] = [
  "Error: this file is not a volume",
  "Error: the volume is damaged: both root records",
]

/** The places of the two root records that are not blank. */
function writtenPlaces(medium: Medium): readonly number[] {
  const record = new Uint8Array(ROOT_BYTES)
  return [0, 1].filter((place) => {
    record.fill(0)
    medium.read(record, place * BLOCK)
    return record.some((byte) => byte !== 0)
  })
}

/**
 * A new volume has lost all flushes with a whole root record, and only a piece of a torn one is left. So it does not open.
 * `medium` is the disk after the power cut, and `said` is what the mount has said. This goes by what the disk itself knows:
 * once a whole record is there, or was for certain, or without that piece the volume did not open either, it is another fault.
 */
export function hasOnlyTornRoot(
  program: VolumeProgram,
  medium: Medium,
  { pages, clock }: AuditOptions,
  said: string,
): boolean {
  if (medium.mustHaveRoot || !REFUSALS.includes(said)) return false
  const places = writtenPlaces(medium)
  if (places.length !== 1) return false
  const without = medium.copy()
  without.write(new Uint8Array(ROOT_BYTES), places[0]! * BLOCK)
  try {
    const options = { pages, checkpointAt: Infinity, file: plainFile(without), clock }
    return program.mount(options).survey().length === 0
  } catch {
    return false
  }
}
