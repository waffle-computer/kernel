/**
 * What says whether a file is still the one that somebody has seen. A caller gets these words and hands them back later, and
 * a change happens only when they still fit. They are made of what the store says, so they also fit after a restart.
 */
import { nsAt } from "../../../../store/time.ts"
import { FileType, type Stat as StoreStat, Time } from "../../../tables/files.ts"
import type { EntryVersion, InodeVersion } from "../../types/rooted.ts"

/** A name in a directory, which has a number that no other directory of its volume ever had. */
export interface Entry {
  readonly directoryIno: number
  readonly name: string
}

/** Contents that changed have a time that no other change has. Of a directory, that is the time that programs see. */
const contentOf = ({ type, times }: StoreStat): string =>
  String(nsAt(times, type === FileType.DIR ? Time.MODIFIED : Time.CONTENTS))
/**
 * All that is said of a file besides its contents, but not when that changed: giving a file another name changes that time
 * too, and the version of a new file has to be known before it gets its name.
 */
const metadataOf = ({ mode, uid, gid, nlink, times }: StoreStat): string =>
  [mode, uid, gid, nlink, nsAt(times, Time.MODIFIED)].join(".")

export const inodeVersion = (stat: StoreStat): InodeVersion => ({
  file: `${stat.volume}:${stat.ino}`,
  content: contentOf(stat),
  metadata: metadataOf(stat),
})
export const entryVersion = (stat: StoreStat, { directoryIno, name }: Entry): EntryVersion => ({
  ...inodeVersion(stat),
  entry: `${directoryIno}:${stat.ino}:${name}`,
})
export const isSameVersion = (one: EntryVersion, other: EntryVersion): boolean =>
  one.file === other.file &&
  one.content === other.content &&
  one.metadata === other.metadata &&
  one.entry === other.entry
