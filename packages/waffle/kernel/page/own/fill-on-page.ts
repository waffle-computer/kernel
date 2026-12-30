/** Without a Worker the page fills a pending file itself, yielding whenever the disk has to make room. */
import type { Fill } from "../../late/pending.ts"
import type { PageFiles } from "../page-files.ts"

export function fillOnPage(files: PageFiles): Fill {
  if (files.inRust) return (row, source, bytes, signal) => files.bring(row, source, bytes, signal)
  return (row, source, bytes, signal) =>
    files.patient(() => {
      signal?.throwIfAborted()
      return files.fillContents(row, source, bytes)
    })
}
