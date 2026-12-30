/** Who has the blocks of a system. What is in them is told where it belongs. */
import { BLOCK_BASE, KernelRows } from "../../core.ts"
import { EVENTS_TAG, ROWS_TAG } from "../../../../kernel/tables/watches.ts"
import { MAX_WORKERS, MOST_PROCS } from "../../../../kernel/tables/layout.ts"
import { MODULE_TAG } from "../../../../kernel/tables/process.ts"
import type { Part, Seen } from "./seen.ts"

/** The kinds of owners, each from its first number on. */
const OWNERS: readonly (readonly [
  first: number,
  nameOf: (which: number, seen: Seen) => string | undefined,
])[] = [
  [1, (slot, { processes }) => processes.nameAt(slot)],
  // A pipe says itself how much room it has.
  [MOST_PROCS + 1, () => undefined],
  [MODULE_TAG - MAX_WORKERS, (worker) => `worker ${worker}, until it is gone`],
  [MODULE_TAG, (terminal) => `terminal ${terminal}`],
  [EVENTS_TAG, (inotify) => `inotify ${inotify}`],
  [ROWS_TAG, () => "all watches on files"],
  [
    KernelRows.TEXT_TAG,
    (file, { processes }) => `the text that ${processes.descriptorOf(file)} reads`,
  ],
]
function ownerOf(owner: number, seen: Seen): string | undefined {
  const kind = OWNERS.findLast(([first]) => owner >= first)
  return kind?.[1](owner - kind[0], seen)
}
export const blocks: Part = (seen, all) => {
  const counts = new Map<string, number>()
  for (let block = 0; block < seen.at.blocks; block++) {
    const name = ownerOf(seen.words[BLOCK_BASE + block]!, seen)
    if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  all.set(
    "the blocks",
    Object.fromEntries(Array.from(counts, ([name, count]) => [`of ${name}`, String(count)])),
  )
}
