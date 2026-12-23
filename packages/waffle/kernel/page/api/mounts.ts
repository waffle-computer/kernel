/** File systems beside the root. `kernel/late/` has those that are built. */
import type { Runtime } from "../../../runtime.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import { notBuilt, notBuiltLater } from "./not-built.ts"
import type { Page } from "./page.ts"

export type MountsApi = Pick<Runtime, "mounts">
export type FoldersApi = Pick<RuntimeFilesystem, "directoryHandle">
/** Options that this group will read. */
export const MOUNT_OPTIONS = ["mounts", "filesystemBudget"] as const

export function mountsOf(_page: Page): MountsApi {
  return {
    mounts: {
      list: notBuilt("mounts.list"),
      mount: notBuiltLater("mounts.mount"),
      bind: notBuiltLater("mounts.bind"),
      unmount: notBuiltLater("mounts.unmount"),
    },
  }
}
export function foldersOf(_page: Page): FoldersApi {
  return { directoryHandle: notBuiltLater("filesystem.directoryHandle") }
}
