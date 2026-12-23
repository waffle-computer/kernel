import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** A scratch host directory for one case, and its removal. */
export interface HostScratch {
  readonly path: string
  remove(): void
}

export function makeHostScratch(prefix = "waffle-hostfs-"): HostScratch {
  const path = mkdtempSync(join(tmpdir(), prefix))
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) }
}
