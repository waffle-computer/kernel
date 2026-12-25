/** Checks that hold between the kernel's tables and the file store. */
import type { Files } from "./files.ts"
import type { Kernel } from "./kernel/kernel.ts"
import { F, FileKind, MAX_FILES } from "./kernel/layout.ts"

/**
 * Every open file has the one handle that names its row, and every handle has a row. Call it on a quiet kernel, or with the
 * handles that a Worker has for itself, as while it starts a program.
 */
export function auditFiles(kernel: Kernel, files: Files, own: readonly number[] = []): string[] {
  const wrong: string[] = []
  const handleOf = new Map<number, number>()
  for (const { handle, row, ino } of files.handles()) {
    if (own.includes(handle)) continue
    if (handleOf.has(row)) wrong.push(`row ${row} has handles ${handleOf.get(row)} and ${handle}`)
    handleOf.set(row, handle)
    const kind: FileKind = row < MAX_FILES ? kernel.fileWord(row, F.Kind) : FileKind.Free
    if (row >= MAX_FILES || kernel.handleOf(row) === 0) wrong.push(`handle ${handle} of file ${ino} names row ${row}, which is ${FileKind[kind]}`)
  }
  for (let row = 0; row < MAX_FILES; row++) {
    const noted = kernel.handleOf(row)
    if (noted !== 0 && handleOf.get(row) !== noted) wrong.push(`row ${row} notes handle ${noted}, but ${handleOf.get(row)} names it`)
  }
  return wrong
}
