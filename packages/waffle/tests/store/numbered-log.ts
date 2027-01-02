import { firstRoot, R, Root } from "../../store/disk/root.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../store/disk/space.ts"
import { MemoryFile } from "./memory-file.ts"

/** A signed word in both a log chunk and the root record. */
export const LAST = 0x7fff_ffff

/** Start an empty log at a chosen number so the following commits use the real writer and checksums. */
export function numberedLog(group: number): MemoryFile {
  const file = new MemoryFile()
  file.truncate(2 * SEGMENT)
  const words = firstRoot(SEGMENT_BLOCKS)
  words[R.LOG_GROUP] = group
  new Root(file, words).write(group)
  file.flush()
  return file
}
