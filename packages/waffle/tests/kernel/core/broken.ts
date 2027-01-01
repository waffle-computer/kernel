/**
 * Each case starts with fresh tables. A trap alone could be any failing Wasm instruction, so the word that notes the place decides.
 * Some callers have looked at it already, and leave as a Worker does that was told to stop.
 */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { BrokenWord } from "../../../kernel/core/shared-numbers.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import { F, FILE_BASE, G } from "../../../kernel/tables/layout.ts"
import { HandleField as H, InodeField as I } from "../../../kernel/tables/store.ts"
import type { Findings } from "./findings.ts"

export function stopped(
  f: Findings,
  h: Hand,
  place: number,
  row: number | (() => number),
  call: () => unknown,
): void {
  const { words } = h.world
  f.equal("before the call", words[G.Broken], 0)
  try {
    const result = call()
    throw new Error(`the call returned ${result}`)
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError || error instanceof Condemned)) throw error
  }
  const number = typeof row === "number" ? row : row()
  f.equal("the place and row", words[G.Broken], (number << BrokenWord.PLACE_BITS) | place)
}

/** Rows for a descriptor that the call still holds. Offsets are in the whole memory. */
export function opened(h: Hand, fd: number, field = F.Target) {
  if (fd < 0) throw new Error(`open returned ${fd}`)
  const { kernel, words, at } = h.world
  const file = kernel.file(h.task.slot, fd)
  const kind = FILE_BASE + file * F.WORDS + F.Kind
  const target = FILE_BASE + file * F.WORDS + field
  const handle = words[target]!
  const node = at.base + at.handle + handle * H.WORDS + H.INODE
  const inode = words[node]!
  const start = at.base + at.inode + inode * I.WORDS
  return { file, kind, target, handle, node, inode, start, words }
}
