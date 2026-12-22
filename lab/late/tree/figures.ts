/** What the disk Worker counts, as numbers since the start. */
import { Head } from "../../files/src/shared/layout.ts"

const COUNTED = {
  commits: Head.COMMITS, trees: Head.CHECKPOINTS, pagesIn: Head.PAGES_IN, pagesOut: Head.PAGES_OUT, directoriesIn: Head.NAMES_IN, directoriesOut: Head.NAMES_OUT,
} as const
const MICROSECONDS = { flushMs: Head.FLUSH_US, longestFlushMs: Head.FLUSH_MAX_US, lockMs: Head.LOCK_US, longestLockMs: Head.LOCK_MAX_US, treeMs: Head.CHECKPOINT_US } as const

export function figuresOf(w: Int32Array): Record<string, number> {
  const counts = Object.entries(COUNTED).map(([name, word]) => [name, w[word]!])
  const times = Object.entries(MICROSECONDS).map(([name, word]) => [name, w[word]! / 1000])
  return Object.fromEntries(counts.concat(times)) as Record<string, number>
}
/** How much each has grown. The longest ones stay as they are. */
export function grown(before: Readonly<Record<string, number>>, after: Readonly<Record<string, number>>): Record<string, number> {
  return Object.fromEntries(Object.entries(after).map(([name, value]) => [name, name.startsWith("longest") ? value : Math.round(value - before[name]!)]))
}
