import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { PAGE_OWNER } from "../../../core.ts"

/** The page can hold a handle directly or through a descriptor. Ignore the programs' own files. */
export function pageHandles(files: PageFiles): number {
  let held = files.orphansOf(PAGE_OWNER).length
  const { inRust } = files
  if (!inRust) return held
  for (const { handle } of files.handles()) {
    if (inRust.descriptorOf(handle)) held++
  }
  return held
}
