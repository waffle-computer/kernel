import { handlesOf } from "../../../audit/handles.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { PAGE_OWNER } from "../../../../../kernel/tables/layout.ts"

/** The page can hold a handle directly or through a descriptor. Ignore the programs' own files. */
export function pageHandles(files: PageFiles): number {
  let held = 0
  for (const { handle, worker } of handlesOf(files)) {
    if (worker === PAGE_OWNER) held++
    if (files.inRust?.descriptorOf(handle)) held++
  }
  return held
}
