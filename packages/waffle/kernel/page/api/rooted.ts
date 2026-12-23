/** `filesystem.root()`: open files, links, locks, and files that are replaced in one step. */
import type { RuntimeFilesystem } from "../types/files.ts"
import { notBuiltLater } from "./not-built.ts"
import type { Page } from "./page.ts"

export type RootedApi = Pick<RuntimeFilesystem, "root" | "reconcile">

export function rootedOf(_page: Page): RootedApi {
  return {
    root: notBuiltLater("filesystem.root"),
    reconcile: notBuiltLater("filesystem.reconcile"),
  }
}
