/** Checks that hold between the kernel's tables and the file store. */
import type { Files } from "./files.ts"
import type { Kernel } from "./kernel/kernel.ts"
import { F, FileKind, isStored, MAX_FILES } from "./kernel/layout.ts"

/** Every open file has the one handle that names its row, and every handle has a row. Call it on a quiet kernel. */
export function auditFiles(kernel: Kernel, files: Files): string[] {
  const wrong: string[] = []
  const handleOf = new Map<number, number>()
  for (const { handle, row, ino } of files.handles()) {
    if (handleOf.has(row)) wrong.push(`row ${row} has handles ${handleOf.get(row)} and ${handle}`)
    handleOf.set(row, handle)
    const kind: FileKind = row < MAX_FILES ? kernel.fileWord(row, F.Kind) : FileKind.Free
    if (!isStored(kind)) wrong.push(`handle ${handle} of file ${ino} names row ${row}, which is ${FileKind[kind]}`)
  }
  for (let row = 0; row < MAX_FILES; row++) {
    const kind: FileKind = kernel.fileWord(row, F.Kind)
    if (isStored(kind) && handleOf.get(row) !== kernel.fileWord(row, F.Object)) wrong.push(`row ${row} notes handle ${kernel.fileWord(row, F.Object)}, but ${handleOf.get(row)} names it`)
  }
  return wrong
}
