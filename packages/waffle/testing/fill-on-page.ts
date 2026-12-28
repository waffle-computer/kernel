/** Without a Worker the page fills a pending file itself, yielding whenever the disk has to make room. */
import { NO_PROGRAM } from "../kernel/core.ts"
import type { Fill } from "../kernel/late/pending.ts"
import type { PageFiles } from "../kernel/page/page-files.ts"

export function fillOnPage(files: PageFiles): Fill {
  const { inRust } = files
  if (!inRust)
    return (row, source, bytes) => files.patient(() => files.fillContents(row, source, bytes))
  return async (row, source, bytes) => {
    const file = files.identityOf(row)
    const contents = { source, bytes }
    let first = 0
    do {
      const step = { row, file, program: NO_PROGRAM, first }
      first = await files.patient(() => inRust.sure(inRust.fill(step, contents)))
    } while (first > 0)
    return first
  }
}
