/** Without a Worker the page fills a pending file itself, yielding whenever the disk has to make room. */
import type { Fill } from "../../late/pending.ts"
import type { PageFiles } from "../page-files.ts"

export function fillOnPage(files: PageFiles): Fill {
  return (row, source, bytes) => files.patient(() => files.fillContents(row, source, bytes))
}
