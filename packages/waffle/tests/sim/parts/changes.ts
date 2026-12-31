/** Where the faults beside the core are planted, in the parts. */
import { join } from "node:path"
import { kernelFile } from "../disk/sources.ts"
import { Source as OfLock } from "../lock/changes.ts"

export const Source = {
  OWNER: OfLock.OWNER,
  /** The page's side of the terminal. */
  PAGE_SCREEN: kernelFile("terminals", "screen.ts"),
  PAGE_LOOKS: kernelFile("page", "own", "notices.ts"),
  /** Where the programs here sleep. */
  TABLES: join(import.meta.dir, "tables.ts"),
} as const
