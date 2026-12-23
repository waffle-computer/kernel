/** `filesystem.root()`: open files, links, locks, and files that are replaced in one step. */
import { notBuiltLater } from "./not-built.ts"
import type { KernelFilesystem, Page } from "./page.ts"

export type RootedApi = Pick<KernelFilesystem, "root" | "reconcile">

export function rootedOf(_page: Page): RootedApi {
  return {
    root: notBuiltLater("filesystem.root"),
    reconcile: notBuiltLater("filesystem.reconcile"),
  }
}
