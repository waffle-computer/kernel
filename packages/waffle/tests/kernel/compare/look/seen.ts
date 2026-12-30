/** What the parts of the view share: the memory, who has which name, and how lists and rings are told. */
import { BLOCK_BYTES } from "../../../../kernel/tables/layout.ts"
import type { KernelLayout } from "../../../../kernel/tables/memory.ts"
import { bytesIn } from "./bytes.ts"
import type { FilesSeen } from "./files.ts"
import type { Look, Said } from "./look.ts"
import type { ProcessesSeen } from "./processes.ts"
import { whoIn } from "./words.ts"

/** `words` and `bytes` are those of the whole memory. */
export interface Seen {
  readonly words: Int32Array
  readonly bytes: Uint8Array
  readonly at: KernelLayout
  readonly files: FilesSeen
  readonly processes: ProcessesSeen
}
/** Where one part puts what it tells. */
export type Telling = Map<string, Said>
export type Part = (seen: Seen, all: Telling) => void
export const tellParts = (seen: Seen, parts: readonly Part[]): Look => {
  const all: Telling = new Map()
  for (const part of parts) part(seen, all)
  return all
}

/** Lists of those who wait, by what they wait for: `field` is where the bits of a list begin in its row. */
export type Lists = readonly (readonly [what: string, field: number])[]
export function waiting(
  { words, processes }: Seen,
  row: number,
  lists: Lists,
  said: Record<string, string>,
): void {
  for (const [what, field] of lists) {
    const who = whoIn(words, row + field).map((slot) => processes.nameAt(slot))
    if (who.length > 0) said[`waits ${what}`] = who.join(" and ")
  }
}

export const blockAt = ({ at }: Pick<Seen, "at">, block: number): number =>
  at.blockBytes + block * BLOCK_BYTES

/** A ring of `size` bytes from the byte `from` on. What is in it is between two words that only grow. */
export interface Ring {
  readonly from: number
  readonly size: number
  readonly tail: number
  readonly head: number
}
/** `undefined` when nothing is in it. */
export function heldIn(
  { words, bytes }: Pick<Seen, "words" | "bytes">,
  { from, size, tail, head }: Ring,
): string | undefined {
  const first = words[tail]!
  const length = (words[head]! - first) | 0
  if (length === 0) return undefined
  if (length < 0 || length > size) return `${length} bytes of ${size}`
  // `>>> 0`, because both only grow and go below 0 at some time.
  return bytesIn(Uint8Array.from({ length }, (_, i) => bytes[from + (((first + i) >>> 0) % size)]!))
}
