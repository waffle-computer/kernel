/** `filesystem.root()`: open files, links, locks, and files that are replaced in one step. */
import { memoizeLoad } from "../../../core/control/memoize-load.ts"
import type { RuntimeFilesystem } from "../types/files.ts"
import type { Page } from "./page.ts"
import type { Rooted } from "./rooted/start.ts"

export type RootedApi = Pick<RuntimeFilesystem, "root" | "reconcile">

type Code = Pick<typeof import("./rooted/start.ts"), "startRooted">

export function rootedOf(
  { ending, started, supplies }: Pick<Page, "ending" | "started" | "supplies">,
  download = (): Promise<Code> => import("./rooted/start.ts"),
): RootedApi {
  let rooted: Promise<Rooted> | undefined
  // A download that failed is asked for again.
  const load = memoizeLoad(async () => {
    const [all, { startRooted }] = await Promise.all([started, download()])
    return startRooted(all, supplies)
  })
  // After the hooks of whoever uses the runtime, which may have a folder open, and before the files are saved.
  ending.onDispose(async () => {
    const all = await rooted?.catch(() => undefined)
    await all?.end()
  })
  const running = (): Promise<Rooted> => {
    ending.mustHaveFiles()
    return (rooted = load())
  }
  return {
    root: async (path, options) => (await running()).root(path, options),
    reconcile: async (volume, operation) => (await running()).reconcile(volume, operation),
  }
}
