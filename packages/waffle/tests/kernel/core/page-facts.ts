/** Compare the file identity, permissions, size, links and three timestamps visible to a program. */
import type { Seen } from "../callers.ts"
import type { FileRows } from "./file-rows.ts"
import { DentryField } from "../../../kernel/tables/store.ts"
import { Device, FileSystem } from "../../../kernel/abi/file-calls.ts"
import {
  FileType,
  newStat,
  ROOT_INO,
  type Stat as StoreStat,
} from "../../../kernel/tables/files.ts"
import { MAX_FILES } from "../core.ts"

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
const timesOf = (stat: StoreStat): bigint[] =>
  Array.from(new BigInt64Array(stat.times.buffer, stat.times.byteOffset, TIMES))
/** What the page has learned about a file. */
export function ownFacts(stat: StoreStat): string {
  return factsOf(stat, shownType(stat.type), FileSystem.FILES + stat.volume, timesOf(stat))
}
export const theirFacts = (seen: Seen): string => factsOf(seen, seen.type, seen.dev, seen.times)

/** In Rust /dev/tty names the first terminal node after the open files. Only
 * its identity changes. The owner, permissions and times still come from the row.
 */
export function storedFacts(file: StoreStat, inRust: boolean): string {
  if (!inRust || file.type !== FileType.CHAR || file.aux !== Device.TTY) return ownFacts(file)
  return factsOf({ ...file, ino: MAX_FILES + 1 }, file.type, FileSystem.TERMINALS, timesOf(file))
}

function child(rows: FileRows, directory: number, name: string): number | undefined {
  for (const entry of rows.entries(directory))
    if (rows.name(entry) === name) return rows.w[entry + DentryField.CHILD]
  return undefined
}

/** A direct path in an idle fixture. Links in the last component name their own row. */
export function storedFile(rows: FileRows, path: string): StoreStat | undefined {
  let row = ROOT_INO
  for (const part of path.split("/").filter(Boolean)) {
    const next = child(rows, row, part)
    if (next === undefined) return undefined
    row = next
  }
  const file = newStat()
  rows.fill(row, file)
  return file
}
