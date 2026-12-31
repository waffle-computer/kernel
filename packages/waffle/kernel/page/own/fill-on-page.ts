/** Without a Worker the page fills a pending file itself, yielding whenever the disk has to make room. */
import type { Fill } from "../../late/pending.ts"
import type { PageFiles } from "../page-files.ts"

export const fillOnPage =
  (files: PageFiles): Fill =>
  (row, source, bytes, signal) =>
    files.bring(row, source, bytes, signal)
