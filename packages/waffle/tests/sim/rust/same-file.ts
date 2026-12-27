/** What three places say of one file in the same moment: the call of a program, the look of the page, and the tables. */
import type { Facts } from "../../../kernel/core/facts-in-rust.ts"
import { FileType, type StoreStat as Stat, Time } from "../../kernel/core.ts"
import type { FileRows } from "../disk/file-rows.ts"

/** What a program hears, besides the times. */
const TOLD = ["ino", "volume", "type", "mode", "uid", "gid", "nlink", "size"] as const

/** What the page hears otherwise. */
function differ(told: Stat, seen: Stat): string[] {
  const words = TOLD.filter((name) => told[name] !== seen[name]).map(
    (name) => `${name} is ${told[name]} and ${seen[name]}`,
  )
  const isSame = told.times.subarray(0, Time.CONTENTS).every((word, at) => word === seen.times[at])
  return isSame ? words : words.concat("other times")
}

/**
 * Adds to what a program has heard of a file what only the page and the tables know, and answers what they say differently. `found` is
 * a number when the page could not look.
 */
export function completed(into: Stat, found: Facts | number, rows: FileRows): string[] {
  const row = rows.rowOf(into)
  const seen = typeof found === "number" ? undefined : found.stat
  if (!seen) return ["the page finds nothing"]
  into.row = row
  into.aux = 0
  into.times.fill(0, Time.CONTENTS)
  const differences = differ(into, seen)
  if (seen.row !== row) differences.push("another row")
  if (into.type === FileType.DIR) return differences

  const changedAt = rows.contentsAt(row)
  into.times.set(changedAt, Time.CONTENTS)
  if (changedAt.some((word, at) => word !== seen.times[Time.CONTENTS + at]))
    differences.push("another time of its contents")
  if (into.type !== FileType.FILE) return differences

  into.aux = seen.aux
  into.source.set(seen.source)
  if ((seen.aux !== 0) !== rows.isElsewhere(row)) differences.push("contents in another place")
  return differences
}
