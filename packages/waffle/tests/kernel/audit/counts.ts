/** Resources still in use, including those of a process that has not yet been collected. */
import {
  F,
  FILE_BASE,
  FileKind,
  I,
  P,
  PIPE_BASE,
  PROC_BASE,
} from "../../../kernel/tables/layout.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { BLOCK_BASE, MAX_FILES } from "../core/row-layout.ts"
import type { KernelTables } from "./processes.ts"

function openFiles(words: Int32Array, afterKind?: (file: number) => void): number {
  let files = 0
  for (let file = 0; file < MAX_FILES; file++) {
    const row = FILE_BASE + file * F.WORDS
    const kind = words[row + F.Kind]!
    afterKind?.(file)
    if (kind === FileKind.Free) continue
    // A folder whose close is waiting to reach the host has no descriptor any more.
    if (kind === Kind.FOLDER && words[row + F.Own]! < 0) continue
    files++
  }
  return files
}

export function countsOf({ words, at }: KernelTables, afterKind?: (file: number) => void) {
  const used = (start: number, stride: number, rows: number): number => {
    let count = 0
    for (let row = 0; row < rows; row++) if (words[start + row * stride]) count++
    return count
  }
  return {
    processes: used(PROC_BASE + P.State, P.WORDS, at.processes),
    files: openFiles(words, afterKind),
    pipes: used(PIPE_BASE + I.State, I.WORDS, at.pipes),
    blocks: used(BLOCK_BASE, 1, at.blocks),
  }
}
