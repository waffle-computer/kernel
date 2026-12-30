/** Who watches which files, and what they have not read yet. */
import { BLOCK_BYTES, WORD_BYTES } from "../../../../kernel/tables/layout.ts"
import { Event } from "../../../../kernel/tables/watches.ts"
import { EVENT_BYTES } from "../../../../kernel/tables/events.ts"
import { Inotify, INOTIFY_BASE } from "../../../../kernel/tables/rows.ts"
import { ModuleRows } from "../../core.ts"
import { bytesIn } from "./bytes.ts"
import { blockAt, type Part, type Seen, waiting } from "./seen.ts"
import { fieldsOf, isSaid, octal, rowOf } from "./words.ts"

const { FileWatch, MAX_INOTIFY, Watching, WATCHING_BASE } = ModuleRows
/** An unread block says first which one follows and where its records end. */
const BlockHead = { NEXT: 0, END: 1, BYTES: 2 * WORD_BYTES } as const
const INOTIFY = fieldsOf(Inotify, { Lost: isSaid }, [
  // Where the records are, which are told.
  "First",
  "Last",
  "Watches",
  "PageWake",
  "Wait",
])
const FILE_WATCH = fieldsOf(FileWatch, { Mask: octal }, ["Owner", "Inode", "NextHere", "Next"])

/** The records in a block between two of its bytes. */
function recordsIn({ words, bytes }: Seen, block: number, from: number, end: number): string[] {
  const records: string[] = []
  for (let at = from; at < end;) {
    const word = (block + at) / WORD_BYTES
    const [number, mask, pair, nameBytes] = [
      Event.Number,
      Event.Mask,
      Event.Pair,
      Event.NameBytes,
    ].map((field) => words[word + field]!) as [number, number, number, number]
    const next = at + EVENT_BYTES + nameBytes
    if (nameBytes < 0 || next > end) return records.concat(`${end - at} bytes that are no record`)
    const name = bytes.subarray(block + at + EVENT_BYTES, block + next)
    records.push(
      `${number} 0${(mask >>> 0).toString(8)}${pair === 0 ? "" : ` as ${pair}`}${nameIn(name)}`,
    )
    at = next
  }
  return records
}
/** It is filled up with zeros, one at least. */
function nameIn(bytes: Uint8Array): string {
  const end = bytes.indexOf(0)
  if (bytes.length === 0) return ""
  return ` ${bytesIn(end < 0 ? bytes : bytes.subarray(0, end))}`
}
function unread(seen: Seen, row: number): string[] {
  const { words } = seen
  const word = (field: Inotify): number => words[row + field]!
  let records: string[] = []
  let from = word(Inotify.ReadAt)
  for (let block = word(Inotify.First), i = 0; block !== 0; i++) {
    if (i === word(Inotify.Blocks)) return records.concat("more blocks than it has")
    const isLast = block === word(Inotify.Last)
    const bytes = blockAt(seen, block - 1)
    const head = bytes / WORD_BYTES
    const end = isLast ? word(Inotify.WriteAt) : words[head + BlockHead.END]!
    records = records.concat(recordsIn(seen, bytes, from, Math.min(end, BLOCK_BYTES)))
    from = BlockHead.BYTES
    block = isLast ? 0 : words[head + BlockHead.NEXT]!
  }
  return records
}
export const watchers: Part = (seen, all) => {
  for (let i = 0; i < MAX_INOTIFY; i++) {
    const row = INOTIFY_BASE + i * Inotify.WORDS
    if (seen.words[row + Inotify.State] === 0) continue
    const said = rowOf(seen.words, row, INOTIFY)
    const records = unread(seen, row)
    if (records.length > 0) said.unread = records.join("; ")
    waiting(seen, row, [["for it", Inotify.Wait]], said)
    all.set(`inotify ${i}`, said)
  }
}
/** Their rows are in blocks of the kernel. */
export const watchedFiles: Part = (seen, all) => {
  const { words, files } = seen
  const high = words[WATCHING_BASE + Watching.High]!
  const each = BLOCK_BYTES / WORD_BYTES
  for (let i = 0; i < high; i++) {
    const place = i * FileWatch.WORDS
    const block = words[WATCHING_BASE + Watching.Blocks + Math.floor(place / each)]!
    const row = blockAt(seen, block - 1) / WORD_BYTES + (place % each)
    const [owner, inode] = [words[row + FileWatch.Owner]!, words[row + FileWatch.Inode]!]
    if (owner === 0) continue
    const file = files.pathOf(inode) ?? "a file without a name"
    all.set(`inotify ${owner - 1} on ${file}`, rowOf(words, row, FILE_WATCH))
  }
}
