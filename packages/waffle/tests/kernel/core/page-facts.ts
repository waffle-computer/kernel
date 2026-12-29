/** Compare the file identity, permissions, size, links and three timestamps visible to a program. */
import type { Seen } from "../callers.ts"
import { FileSystem, FileType, type StoreStat } from "../core.ts"

const FACTS = ["ino", "mode", "uid", "gid", "nlink", "size"] as const
type Facts = Pick<StoreStat, (typeof FACTS)[number]>
/** A program hears of a named pipe in another way, not in the type. */
const shownType = (type: number): number => (type === FileType.FIFO ? FileType.UNKNOWN : type)
/** Three times of two words. */
const TIMES = 3
const factsOf = (stat: Facts, type: number, device: number, times: readonly bigint[]): string =>
  FACTS.map((name) => `${name} ${stat[name]}`)
    .concat(`type ${type}`, `device ${device}`, `times ${times.join(" ")}`)
    .join(", ")
/** What the page has learned about a file. */
export function ownFacts(stat: StoreStat): string {
  const times = Array.from(new BigInt64Array(stat.times.buffer, stat.times.byteOffset, TIMES))
  return factsOf(stat, shownType(stat.type), FileSystem.FILES + stat.volume, times)
}
export const theirFacts = (seen: Seen): string => factsOf(seen, seen.type, seen.dev, seen.times)
