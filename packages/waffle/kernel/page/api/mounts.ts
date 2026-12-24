/** File systems beside the root. `kernel/late/` has those that are built. */
import type { Runtime } from "../../../runtime.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import type { DirectoryHandles } from "../own/late/directory-handles.ts"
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
export function foldersOf({ ending, started }: Page): FoldersApi {
  let handles: Promise<DirectoryHandles> | undefined
  const load = async (): Promise<DirectoryHandles> => {
    const [{ files }, { DirectoryHandles: All }] = await Promise.all([
      started,
      import("../own/late/directory-handles.ts"),
    ])
    return new All(files)
  }
  ending.onDispose(async () => (await handles?.catch(() => undefined))?.end())
  return {
    directoryHandle: async (path) => {
      ending.mustHaveFiles()
      return (await (handles ??= load())).lease(path)
    },
  }
}
