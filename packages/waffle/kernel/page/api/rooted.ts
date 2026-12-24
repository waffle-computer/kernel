/** `filesystem.root()`: open files, links, locks, and files that are replaced in one step. */
import type { RuntimeFilesystem } from "../types/files.ts"
import { notBuiltLater } from "./not-built.ts"
import type { Page } from "./page.ts"
import type { Rooted } from "./rooted/start.ts"

export type RootedApi = Pick<RuntimeFilesystem, "root" | "reconcile">

export function rootedOf({ ending, started }: Page): RootedApi {
  let rooted: Promise<Rooted> | undefined
  const load = async (): Promise<Rooted> => {
    const [all, { startRooted }] = await Promise.all([started, import("./rooted/start.ts")])
    return startRooted(all)
  }
  // After the hooks of whoever uses the runtime, which may have a folder open, and before the files are saved.
  ending.onDispose(async () => {
    const all = await rooted?.catch(() => undefined)
    await all?.end()
  })
  const running = (): Promise<Rooted> => {
    ending.mustHaveFiles()
    return (rooted ??= load())
  }
  return {
    root: async (path, options) => (await running()).root(path, options),
    reconcile: notBuiltLater("filesystem.reconcile"),
  }
}
